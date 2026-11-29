import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { constants } from 'node:fs';
import * as path from 'node:path';
import { defineTool, inputString } from './registry';

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SEARCH_ENTRIES = 2_000;
const MAX_MATCHES = 100;

async function boundedPath(workspace: string, target: string, allowMissingLeaf = false): Promise<string> {
  const configured = path.resolve(workspace);
  const root = await fs.realpath(configured);
  const base = path.isAbsolute(target) &&
    (target === root || target.startsWith(root + path.sep)) ? root : configured;
  const relative = path.relative(base, path.resolve(base, target));
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Path is outside the workspace');
  }
  if (!relative) return root;
  const parts = relative.split(path.sep);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) throw new Error('Symbolic links are not supported');
    } catch (error) {
      if (!(allowMissingLeaf && index === parts.length - 1 &&
        (error as NodeJS.ErrnoException).code === 'ENOENT')) throw error;
    }
  }
  return current;
}

async function readText(file: string): Promise<string> {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('Expected a regular file');
    if (stat.size > MAX_FILE_BYTES) throw new Error('File exceeds the size limit');
    const buffer = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > MAX_FILE_BYTES) throw new Error('File exceeds the size limit');
    return buffer.toString('utf8', 0, length);
  } finally {
    await handle.close();
  }
}

export const fileTools = [
  defineTool('files.read', 'read', 'Read a workspace text file', async (input, ctx) => {
    const target = inputString(input, 'path');
    const file = await boundedPath(ctx.workspaceDir, target);
    ctx.signal?.throwIfAborted();
    return { summary: 'Read ' + target, data: { content: await readText(file) } };
  }),
  defineTool('files.write', 'write', 'Atomically write a workspace text file', async (input, ctx) => {
    const target = inputString(input, 'path');
    const content = inputString(input, 'content', true);
    const bytes = Buffer.byteLength(content);
    if (bytes > MAX_FILE_BYTES) throw new Error('Content exceeds the size limit');
    const file = await boundedPath(ctx.workspaceDir, target, true);
    const current = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (current && !current.isFile()) throw new Error('Expected a regular file');
    const temp = path.join(path.dirname(file), '.rufus-' + randomUUID());
    ctx.signal?.throwIfAborted();
    const handle = await fs.open(temp, 'wx', current ? current.mode & 0o777 : 0o600);
    try {
      try {
        await handle.writeFile(content);
      } finally {
        await handle.close();
      }
      ctx.signal?.throwIfAborted();
      await fs.rename(temp, file);
    } finally {
      await fs.rm(temp, { force: true });
    }
    return { summary: 'Wrote ' + target, data: { bytes } };
  }),
  defineTool('files.search', 'read', 'Search workspace files for literal text', async (input, ctx) => {
    const query = inputString(input, 'query').toLowerCase();
    const target = (input as { path?: unknown }).path ?? '.';
    if (typeof target !== 'string') throw new Error('Expected a string for path');
    const root = await fs.realpath(ctx.workspaceDir);
    const start = await boundedPath(ctx.workspaceDir, target);
    const matches: { path: string; line: number; text: string }[] = [];
    let visited = 0;

    async function visit(file: string): Promise<void> {
      ctx.signal?.throwIfAborted();
      visited++;
      const stat = await fs.lstat(file);
      if (stat.isDirectory()) {
        const dir = await fs.opendir(file);
        for await (const entry of dir) {
          if (visited >= MAX_SEARCH_ENTRIES || matches.length >= MAX_MATCHES) break;
          await visit(path.join(file, entry.name));
        }
      } else if (stat.isFile() && stat.size <= MAX_FILE_BYTES) {
        const content = await readText(file);
        if (content.includes('\0')) return;
        const lines = content.split(/\r?\n/);
        for (const [index, line] of lines.entries()) {
          if (!line.toLowerCase().includes(query)) continue;
          matches.push({ path: path.relative(root, file), line: index + 1, text: line.slice(0, 1024) });
          if (matches.length >= MAX_MATCHES) break;
        }
      }
    }

    await visit(start);
    return {
      summary: 'Found ' + matches.length + ' matching lines',
      data: { matches, truncated: visited >= MAX_SEARCH_ENTRIES || matches.length >= MAX_MATCHES },
    };
  }),
];
