import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { investigateBug, readBugProposal } from './tasks.ts';

describe('local bug investigations', () => {
  let directory: string;
  let projectRoot: string;
  let stateDirectory: string;
  const source = 'export const displayedTotal = 0;\n';
  const signal = new AbortController().signal;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'jarvis-tasks-'));
    projectRoot = join(directory, 'project');
    stateDirectory = join(directory, 'state');
    await mkdir(projectRoot);
    await writeFile(join(projectRoot, 'total.ts'), source);
  });

  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it('stores a proposal for local review and leaves the source alone', async () => {
    const reply = 'total.ts:1 hard-codes the total. Use the sum of the item prices.';
    const think = vi.fn(async () => ({
      doing: 'Investigating', matters: 'Wrong total', jarvis: 'Propose a fix', reply,
      action: { capability: 'mac.notify', argument: 'send this' },
    }));
    const result = await investigateBug(
      { projectRoot, stateDirectory, files: ['total.ts'], model: { think } },
      'The cart always displays zero.', signal,
    );
    expect(think).toHaveBeenCalledOnce();
    expect(think).toHaveBeenCalledWith(expect.objectContaining({
      bugReport: 'The cart always displays zero.',
      sources: [{ path: 'total.ts', content: source }],
    }), signal);
    expect(result).toEqual({
      id: expect.any(String), createdAt: expect.any(String), request: 'The cart always displays zero.',
      files: ['total.ts'], proposal: reply,
    });
    expect(await readBugProposal(stateDirectory, result.id)).toEqual(result);
    const saved = await stat(join(stateDirectory, 'bug-proposals', result.id + '.json'));
    expect(saved.mode & 0o777).toBe(0o600);
    expect(await readFile(join(projectRoot, 'total.ts'), 'utf8')).toBe(source);
  });

  it('rejects traversal, symlinks, and oversized files before consulting the model', async () => {
    const think = vi.fn(async () => ({}));
    await writeFile(join(directory, 'outside.ts'), 'outside scope');
    await symlink(join(directory, 'outside.ts'), join(projectRoot, 'alias.ts'));
    await writeFile(join(projectRoot, 'large.ts'), 'x'.repeat(24_001));
    for (const path of ['../outside.ts', 'alias.ts', 'large.ts']) {
      await expect(investigateBug(
        { projectRoot, stateDirectory, files: [path], model: { think } }, 'Wrong total.', signal,
      )).rejects.toThrow(/Investigation files/);
    }
    expect(think).not.toHaveBeenCalled();
  });

  it('leaves no proposal for invalid model output or cancelled work', async () => {
    const controller = new AbortController();
    const options = { projectRoot, stateDirectory, files: ['total.ts'] };
    await expect(investigateBug(
      { ...options, model: { think: async () => ({ action: 'apply patch' }) } }, 'Wrong total.', signal,
    )).rejects.toThrow('valid bug proposal');
    await expect(investigateBug({
      ...options,
      model: { think: async () => {
        controller.abort();
        return { reply: 'Too late' };
      } },
    }, 'Wrong total.', controller.signal)).rejects.toThrow('aborted');
    await expect(stat(stateDirectory)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
