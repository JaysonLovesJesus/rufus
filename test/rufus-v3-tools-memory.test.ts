import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryIndex } from '../packages/rufus-v3/src/memory';
import { RufusV3Store, type TraceRecord } from '../packages/rufus-v3/src/store';
import { createDefaultToolRegistry, ToolRegistry } from '../packages/rufus-v3/src/tools';
import { defineTool } from '../packages/rufus-v3/src/tools/registry';

let workspaceDir: string;
beforeEach(async () => {
  workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'rufus-v3-'));
});
afterEach(async () => {
  await fs.rm(workspaceDir, { recursive: true, force: true });
});

describe('MemoryIndex', () => {
  it('ranks by query terms, term frequency and recency', () => {
    const index = new MemoryIndex(workspaceDir);
    const at = new Date().toISOString();
    const old = '2020-01-01T00:00:00.000Z';
    index.add({ id: 'old', at: old, source: 'mail', text: 'budget approved' });
    index.add({ id: 'new', at, source: 'mail', text: 'budget approved' });
    index.add({ id: 'specific', at, source: 'mail', text: 'budget budget approved' });
    index.add({ id: 'unrelated', at, source: 'mail', text: 'team lunch' });
    expect(index.search('BUDGET!').map(({ id }) => id)).toEqual(['specific', 'new', 'old']);
    expect(index.search('team budget', 1)[0].id).toBe('unrelated');
    expect(index.search('   ')).toEqual([]);
    expect(index.recent(0)).toEqual([]);
    expect(new MemoryIndex(workspaceDir).size()).toBe(4);
  });

  it('sees records written by the store and tolerates malformed JSONL', async () => {
    const index = new MemoryIndex(workspaceDir);
    const store = new RufusV3Store(workspaceDir);
    const event = store.recordEvent({ id: 'ev1', source: 'mail', subject: 'Sprint retrospective', body: 'Friday' });
    store.appendTrace({
      runId: 'run1', at: event.at!, event, status: 'completed', stats: {} as TraceRecord['stats'], trace: [],
    });
    await fs.appendFile(path.join(workspaceDir, 'events.jsonl'), '{broken\n');
    expect(index.size()).toBe(2);
    expect(index.search('retrospective')[0]).toMatchObject({ id: 'ev1', source: 'mail' });
    expect(index.search('completed')[0]).toMatchObject({ id: 'trace:run1', source: 'trace' });
  });
});

describe('ToolRegistry', () => {
  it('preserves tool effects and supplies receipt timing', async () => {
    const registry = new ToolRegistry();
    for (const effect of ['read', 'write'] as const) {
      registry.register(defineTool(effect, effect, effect, async () => ({ summary: 'Done' })));
    }
    expect(registry.list().map(({ name }) => name)).toEqual(['read', 'write']);
    for (const effect of ['read', 'write'] as const) {
      const receipt = await registry.execute(effect, {}, { workspaceDir });
      expect(receipt).toMatchObject({ tool: effect, effect, ok: true, summary: 'Done' });
      expect(receipt.durationMs).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(Date.parse(receipt.at))).toBe(true);
    }
    expect(await registry.execute('missing', {}, { workspaceDir })).toMatchObject({ ok: false, error: 'Unknown tool: missing' });
  });

  it('times out and aborts the tool context', async () => {
    const registry = new ToolRegistry(20);
    const abort = vi.fn();
    registry.register(defineTool('slow', 'write', 'Slow operation', async (_input, ctx) => {
      ctx.signal?.addEventListener('abort', abort);
      return new Promise(() => {});
    }));
    expect(await registry.execute('slow', {}, { workspaceDir })).toMatchObject({
      effect: 'write', ok: false, error: 'Tool timed out',
    });
    expect(abort).toHaveBeenCalledOnce();
  });

  it('writes, reads and searches real files without crossing the workspace', async () => {
    const registry = createDefaultToolRegistry({ workspaceDir });
    const execute = (name: string, input: unknown) => registry.execute(name, input, { workspaceDir });
    expect(await execute('files.write', { path: 'notes.txt', content: 'First\nSecond line' })).toMatchObject({
      effect: 'write', ok: true,
    });
    expect(await execute('files.read', { path: './notes.txt' })).toMatchObject({
      effect: 'read', ok: true, data: { content: 'First\nSecond line' },
    });
    expect(await execute('files.search', { query: 'SECOND' })).toMatchObject({
      effect: 'read', ok: true, data: { matches: [{ path: 'notes.txt', line: 2, text: 'Second line' }] },
    });
    await fs.symlink(os.tmpdir(), path.join(workspaceDir, 'outside'));
    expect(await execute('files.read', { path: '../outside.txt' })).toMatchObject({ ok: false });
    expect(await execute('files.write', { path: 'outside/file.txt', content: '' })).toMatchObject({ ok: false });
    expect(await execute('files.search', { path: 'outside', query: 'test' })).toMatchObject({ ok: false });
  });

  it('allowlists read commands, truncates output, and aborts a shell write', async () => {
    const registry = createDefaultToolRegistry({ workspaceDir, timeoutMs: 150 });
    const execute = (name: string, command: string) => registry.execute(name, { command }, { workspaceDir });
    expect(await execute('shell.read', 'uname -s')).toMatchObject({
      effect: 'read', ok: true, data: { stdout: expect.stringMatching(/\S/), truncated: false },
    });
    for (const command of ['ls; touch marker', 'git status --help', 'ls > marker', 'rm marker']) {
      expect(await execute('shell.read', command)).toMatchObject({ effect: 'read', ok: false });
    }
    const output = await execute('shell.run', 'head -c 40000 /dev/zero');
    expect(output).toMatchObject({ effect: 'write', ok: true, data: { truncated: true } });
    expect((output.data as { stdout: string }).stdout.length).toBe(32 * 1024);
    expect(await execute('shell.run', 'sleep 10; touch marker')).toMatchObject({ ok: false, error: 'Tool timed out' });
    await expect(fs.stat(path.join(workspaceDir, 'marker'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reads Git status and log and rejects repositories with configured filters', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspaceDir });
    git('init', '-q');
    git('-c', 'user.name=Rufus Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
      '-c', 'core.hooksPath=/dev/null', 'commit', '-qm', 'Initial commit', '--allow-empty');
    await fs.writeFile(path.join(workspaceDir, 'untracked.txt'), 'hello');
    const registry = createDefaultToolRegistry({ workspaceDir });
    const run = (command: string) => registry.execute('shell.read', { command }, { workspaceDir });
    expect(await run('git status --short')).toMatchObject({
      ok: true, data: { stdout: '?? untracked.txt\n' },
    });
    expect(await run('git log --oneline -1')).toMatchObject({
      ok: true, data: { stdout: expect.stringContaining('Initial commit') },
    });
    git('config', 'filter.custom.clean', 'cat');
    expect(await run('git status')).toMatchObject({
      ok: false, error: expect.stringContaining('filters are configured'),
    });
  });

  it('dispatches engine plans to tools with real receipts and injectable communications', async () => {
    const telegram = vi.fn(async () => ({ messageId: 1 }));
    const search = vi.fn(async () => ['message-1']);
    const archive = vi.fn(async () => {});
    const today = vi.fn(async () => ['event-1']);
    const update = vi.fn(async () => {});
    const { executePlan } = createDefaultToolRegistry({ workspaceDir, telegram, gmail: { search, archive }, calendar: { today, update } });
    const plan = (action: string, target = '', detail = '') => executePlan({ summary: action, action, target, detail });
    expect(await plan('files.write', 'output.txt', 'saved')).toMatchObject({ tool: 'files.write', ok: true });
    expect(await fs.readFile(path.join(workspaceDir, 'output.txt'), 'utf8')).toBe('saved');
    expect(await plan('files.read', 'output.txt')).toMatchObject({ data: { content: 'saved' } });
    expect(await plan('files.search', '.', 'saved')).toMatchObject({ ok: true });
    expect(await plan('shell.read', 'uname')).toMatchObject({ ok: true });
    expect(await plan('telegram.send', '', 'hello')).toMatchObject({ data: { messageId: 1 } });
    expect(await plan('gmail.search', 'is:unread')).toMatchObject({ data: ['message-1'] });
    expect(await plan('gmail.archive', 'message-1')).toMatchObject({ ok: true });
    expect(await plan('calendar.today')).toMatchObject({ data: ['event-1'] });
    expect(await plan('calendar.update', 'event-1', '{"summary":"New"}')).toMatchObject({ ok: true });
    expect(await plan('calendar.update', 'event-1', 'invalid')).toMatchObject({ ok: false });
    expect(telegram).toHaveBeenCalledWith('hello', expect.any(AbortSignal));
    expect(archive).toHaveBeenCalledWith('message-1', expect.any(AbortSignal));
    expect(update).toHaveBeenCalledExactlyOnceWith('event-1', { summary: 'New' }, expect.any(AbortSignal));
    expect(await plan('unknown')).toMatchObject({ ok: false });
  });
});
