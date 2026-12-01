import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Observation } from './observation.ts';

export interface SourcesConfig {
  /** The token is used only for read requests to Beeper Desktop on loopback. */
  beeper?: { token: string; chatIds: readonly string[] };
  /** The connected Ardia default profile, unless a profile is explicitly selected. */
  ardia?: { profile?: string };
  yabHistory?: string;
  /** Include page titles and paths for enabled browser sources. Queries and fragments are omitted. */
  includeBrowserDetails?: boolean;
  /** Include basenames for changed documents in selected roots. */
  includeFileNames?: boolean;
  /** Include UTF-8 excerpts from changed .txt, .md and .csv files in selected roots. */
  includeFileContents?: boolean;
  /** Absolute, canonical directory paths. Only direct, non-hidden document files are considered. */
  fileRoots?: readonly string[];
}

export interface PollingSource {
  id: string;
  poll(cursor: unknown, signal: AbortSignal): Promise<{ cursor: unknown; observations: Observation[] }>;
}

const run = promisify(execFile);
const pageSize = 32;
const maxDirectoryEntries = 512;
const millisecondsPerMinute = 60_000;
const maxExcerptBytes = 2048;
const maxHistoryBytes = 16_000_000;
const textExtensions = new Set(['.md', '.txt', '.csv']);
const documentExtensions = new Set(['.md', '.txt', '.rtf', '.pdf', '.docx', '.xlsx', '.pptx', '.csv']);

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function cleanText(value: string, limit: number) {
  return value.slice(0, limit).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim();
}

async function readRegularFile(path: string, expected: BigIntStats, limit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!expected.isFile() || expected.nlink !== 1n) throw new Error('Expected a regular file with one link');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await file.stat({ bigint: true });
    if (opened.dev !== expected.dev || opened.ino !== expected.ino || !opened.isFile() || opened.nlink !== 1n
      || opened.ctimeNs !== expected.ctimeNs) throw new Error('File changed before opening');
    const buffer = Buffer.alloc(Math.min(limit, Number(opened.size)));
    let length = 0;
    while (length < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    signal.throwIfAborted();
    const current = await file.stat({ bigint: true });
    if (current.ctimeNs !== opened.ctimeNs || length !== buffer.length) throw new Error('File changed during read');
    return buffer.subarray(0, length);
  } finally {
    await file.close();
  }
}

function browserObservation(app: 'Ardia' | 'Yab', row: Record<string, unknown>, includeDetails: boolean): Observation | undefined {
  const { url, title } = row;
  if (typeof url !== 'string') return;
  let page: URL;
  try {
    page = new URL(url);
  } catch {
    return;
  }
  if (page.protocol !== 'https:' && page.protocol !== 'http:') return;
  const observation: Observation = {
    app, title: app === 'Ardia' ? page.hostname : 'Recently visited site', url: page.origin,
  };
  if (includeDetails) {
    if (typeof title === 'string') observation.detail = cleanText(title, 256) || undefined;
    // Keep the origin when the path is too long to include intact.
    if (page.pathname.length <= 1024) observation.url = page.origin + page.pathname;
  }
  return observation;
}

async function beeperPage(url: URL, token: string, signal: AbortSignal) {
  try {
    const response = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    const decoder = new TextDecoder();
    let body = '';
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > 2_000_000) throw new Error('Page exceeds size limit');
      body += decoder.decode(chunk, { stream: true });
    }
    return record(JSON.parse(body + decoder.decode()));
  } catch {
    signal.throwIfAborted();
    throw new Error('Beeper Desktop page unavailable. Check the local API and access token.');
  }
}

export async function recentBeeperChatIds(token: string, limit: number, signal: AbortSignal) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new Error('Select between one and eight recent Beeper chats.');
  const url = new URL('/v1/chats', 'http://127.0.0.1:23373');
  url.searchParams.set('limit', String(limit));
  const page = await beeperPage(url, token, signal);
  if (!Array.isArray(page.items)) throw new Error('Beeper returned an invalid chat list.');
  return page.items.map(item => record(item).id).filter((id): id is string => typeof id === 'string').slice(0, limit);
}

function beeperSource(token: string, chatId: string): PollingSource {
  const id = `beeper:${digest(chatId)}`;
  return {
    id,
    async poll(cursor, signal) {
      const key = record(cursor).key;
      const anchor = typeof key === 'string' && key.length <= 1024 ? key : '';
      const url = new URL(`/v1/chats/${encodeURIComponent(chatId)}/messages`, 'http://127.0.0.1:23373');
      if (anchor) {
        url.searchParams.set('cursor', anchor);
        url.searchParams.set('direction', 'after');
      }
      const page = await beeperPage(url, token, signal);
      const next = page.newestCursor;
      if (!Array.isArray(page.items) || (next != null && (typeof next !== 'string' || next.length > 1024))
        || (page.items.length > 0 && !next) || (page.hasMore && anchor && (!next || next === anchor))) {
        throw new Error('Beeper Desktop returned an invalid message page.');
      }
      const observations: Observation[] = [];
      const seen = new Set([anchor]);
      for (const item of page.items) {
        const message = record(item);
        if (typeof message.sortKey !== 'string' || seen.has(message.sortKey) || message.isHidden || message.isDeleted || message.isSender
          || message.type === 'REACTION') continue;
        if (!anchor && typeof message.timestamp === 'string'
          && Date.now() - Date.parse(message.timestamp) > millisecondsPerMinute * 5) continue;
        seen.add(message.sortKey);
        observations.push({ app: 'Beeper', title: 'Incoming message in a selected chat' });
      }
      return { cursor: { key: next || anchor }, observations };
    },
  };
}

function ardiaSource(profile: string | undefined, includeDetails: boolean): PollingSource {
  return {
    id: profile ? `ardia:${digest(profile)}` : 'ardia',
    async poll(cursor, signal) {
      signal.throwIfAborted();
      const previous = record(cursor);
      const untilNow = Date.now() - 1000;
      const since = count(previous.since) ? previous.since : Math.max(0, untilNow - 5 * millisecondsPerMinute);
      const until = count(previous.until) && previous.until >= since
        ? previous.until
        : Math.min(untilNow, since + 5 * millisecondsPerMinute);
      const offset = count(previous.offset) ? previous.offset : 0;
      if (until < since) return { cursor, observations: [] };
      let page: Record<string, unknown>;
      try {
        const { stdout } = await run('ardia', [
          'call', 'history.search', '--json', '--timeout', '4', '--params',
          JSON.stringify({ profile, since, until, offset, limit: pageSize }),
        ], { signal, timeout: 5000, maxBuffer: 256_000 });
        page = record(JSON.parse(stdout));
      } catch {
        signal.throwIfAborted();
        throw new Error('Ardia history unavailable. Check that Ardia is running and the selected profile is accessible.');
      }
      const next = page.nextOffset;
      if (!Array.isArray(page.items) || page.items.length > pageSize || (next != null && (!count(next) || next <= offset))) {
        throw new Error('Ardia returned an invalid history page.');
      }
      if (page.truncated && next == null) {
        throw new Error('Ardia history exceeded its scan limit.');
      }
      const observations: Observation[] = [];
      for (const item of page.items) {
        const observation = browserObservation('Ardia', record(item), includeDetails);
        if (observation) observations.push(observation);
      }
      return {
        cursor: count(next) ? { since, until, offset: next } : { since: until + 1 },
        observations,
      };
    },
  };
}

function fileSource(root: string, { includeFileNames, includeFileContents }: SourcesConfig): PollingSource {
  return {
    id: `files:${digest(root)}`,
    async poll(cursor, signal) {
      const previous = record(cursor);
      const snapshot: Record<string, string> = {};
      const observations: Observation[] = [];
      try {
        signal.throwIfAborted();
        if (await realpath(root) !== root) throw new Error('Expected a canonical directory');
        const directory = await opendir(root);
        let inspected = 0;
        for await (const entry of directory) {
          signal.throwIfAborted();
          if (++inspected > maxDirectoryEntries) throw new Error('Directory exceeds scan limit');
          if (!entry.isFile() || entry.name.startsWith('.')) continue;
          const extension = extname(entry.name).toLowerCase();
          if (!documentExtensions.has(extension)) continue;
          const path = join(root, entry.name);
          const metadata = await lstat(path, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (!metadata?.isFile()) continue;
          const key = digest(entry.name);
          const version = digest(`${metadata.ino}:${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}`);
          if (previous[key] !== version && cursor != null) {
            if (observations.length >= pageSize) {
              if (typeof previous[key] === 'string') snapshot[key] = previous[key];
              continue;
            }
            const observation: Observation = { app: 'Files', title: `Updated ${extension.slice(1).toUpperCase()} file` };
            const detail = [`${metadata.size} bytes`];
            if (includeFileNames === true) detail.unshift(cleanText(entry.name, 256));
            if (includeFileContents === true && textExtensions.has(extension)) {
              try {
                if (await realpath(root) === root) {
                  const bytes = await readRegularFile(path, metadata, maxExcerptBytes, signal);
                  const decoder = new TextDecoder('utf-8', { fatal: true });
                  const excerpt = cleanText(decoder.decode(bytes, { stream: metadata.size > maxExcerptBytes }), maxExcerptBytes);
                  if (excerpt && !bytes.includes(0)) detail.push(excerpt);
                }
              } catch {
                signal.throwIfAborted();
                // Keep metadata if the excerpt is unavailable.
              }
            }
            observation.detail = detail.join('\n');
            observations.push(observation);
          }
          snapshot[key] = version;
        }
      } catch {
        signal.throwIfAborted();
        throw new Error('Selected file root must be an accessible canonical directory with at most 512 direct entries.');
      }
      return { cursor: snapshot, observations };
    },
  };
}

function yabSource(history: string, includeDetails: boolean): PollingSource {
  return {
    id: 'yab',
    async poll(cursor, signal) {
      let data: unknown;
      try {
        const metadata = await lstat(history, { bigint: true });
        if (metadata.size > maxHistoryBytes) throw new Error('History exceeds the read limit');
        const bytes = await readRegularFile(history, metadata, maxHistoryBytes, signal);
        data = JSON.parse(bytes.toString('utf8'));
      } catch {
        signal.throwIfAborted();
        throw new Error('Yab history must be a readable regular JSON file within the read limit.');
      }
      const rows = Array.isArray(data) ? data : record(data).items;
      if (!Array.isArray(rows)) throw new Error('Yab returned an invalid history list.');
      const previous = typeof cursor === 'number' ? cursor : undefined;
      let newest = previous ?? 0;
      const observations: Observation[] = [];
      for (const value of rows) {
        const row = record(value);
        if (typeof row.last !== 'number' || !Number.isFinite(row.last)) continue;
        newest = Math.max(newest, row.last);
        if (previous === undefined || row.last <= previous) continue;
        const observation = browserObservation('Yab', row, includeDetails);
        if (observation) {
          if (observations.length === pageSize) observations.shift();
          observations.push(observation);
        }
      }
      return { cursor: newest, observations };
    },
  };
}

export function createSources(config: SourcesConfig): PollingSource[] {
  const sources: PollingSource[] = [];
  if (config.beeper) {
    const { token, chatIds } = config.beeper;
    if (!token.trim() || /[\r\n]/.test(token) || chatIds.length === 0) {
      throw new Error('Beeper requires an access token and at least one selected chat.');
    }
    for (const chatId of new Set(chatIds)) {
      if (!chatId.trim() || chatId === '.' || chatId === '..') throw new Error('Invalid selected Beeper chat.');
      sources.push(beeperSource(token, chatId));
    }
  }
  if (config.ardia) sources.push(ardiaSource(config.ardia.profile, config.includeBrowserDetails === true));
  if (config.yabHistory) sources.push(yabSource(config.yabHistory, config.includeBrowserDetails === true));
  const roots = new Set<string>();
  for (const root of config.fileRoots ?? []) {
    if (!isAbsolute(root)) throw new Error('File roots must be absolute directory paths.');
    roots.add(resolve(root));
  }
  for (const root of roots) sources.push(fileSource(root, config));
  return sources;
}
