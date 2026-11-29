import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ActiveAppSense,
  CalendarSense,
  GmailSense,
  ReposSense,
  SenseError,
  SenseManager,
  TelegramSense,
  createGmailCliFetcher,
  parseLsappinfo,
  parseTelegramUpdates,
  type CommandRunner,
  type Sense,
  type SensePollContext,
  type TelegramFetch,
  type TelegramUpdate,
} from '../packages/rufus-v3/src/senses/index';
import type { V3Sense } from '../packages/rufus-v3/src/daemon';
import type { PendingHuman, V3Event } from '../packages/rufus-v3/src/store';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rufus-v3-senses-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

const NOW = new Date('2026-11-29T12:00:00Z');

function context(overrides: Partial<SensePollContext> = {}): SensePollContext {
  return {
    now: NOW,
    signal: new AbortController().signal,
    lastSuccessAt: null,
    immediate: true,
    warn: () => {},
    onDelivered: () => {},
    ...overrides,
  };
}

const event = (id: string): V3Event => ({ id, source: 'fake', body: id });

function fakeSense(poll: Sense['poll'], overrides: Partial<Sense> = {}): Sense {
  return { id: 'fake', source: 'fake', intervalMs: 1000, poll, ...overrides };
}

describe('SenseManager', () => {
  it('delivers each id once, across polls and restarts, and persists senses.json', async () => {
    const stateDir = tempDir();
    const got: string[] = [];
    const sense = fakeSense(async () => [event('a'), event('a'), event('b')]);
    const make = () =>
      new SenseManager({ stateDir, onEvent: (ev) => got.push(ev.id) }).register(sense);

    const first = make();
    await first.pollAllNow();
    await first.pollAllNow();
    await make().pollAllNow();

    expect(got).toEqual(['a', 'b']);
    const snapshot = JSON.parse(fs.readFileSync(path.join(stateDir, 'senses.json'), 'utf8'));
    expect(snapshot.senses[0]).toMatchObject({ id: 'fake', status: 'ok', events24h: 2 });
  });

  it('backs off exponentially and moves ok -> degraded -> broken -> ok', async () => {
    let failing = false;
    let n = 0;
    const manager = new SenseManager({ onEvent: () => {}, maxBackoffMs: 5000 }).register(
      fakeSense(async () => {
        if (failing) throw new Error('source down');
        return [event(`e${n++}`)];
      }),
    );
    const poll = async () => (await manager.pollAllNow())[0];

    expect(manager.health()[0].status).toBe('quiet');
    expect((await poll()).status).toBe('ok');

    failing = true;
    expect(await poll()).toMatchObject({ status: 'degraded', consecutiveFailures: 1 });
    expect(manager.nextDelayMs('fake')).toBe(2000);
    await poll();
    expect(manager.nextDelayMs('fake')).toBe(4000);
    expect(await poll()).toMatchObject({
      status: 'broken',
      consecutiveFailures: 3,
      failures24h: 3,
      lastError: 'source down',
    });
    expect(manager.nextDelayMs('fake')).toBe(5000);

    failing = false;
    const recovered = await poll();
    expect(recovered).toMatchObject({ status: 'ok', consecutiveFailures: 0, failures24h: 3 });
    expect(recovered.lastError).toBeUndefined();
    expect(manager.nextDelayMs('fake')).toBe(1000);
  });

  it('staggers scheduled polls, slows down on failure and stops cleanly', async () => {
    vi.useFakeTimers({ now: NOW });
    const calls: Array<[string, number]> = [];
    const failing = (id: string) =>
      fakeSense(
        async () => {
          calls.push([id, Date.now() - NOW.getTime()]);
          throw new Error('nope');
        },
        { id },
      );
    const manager = new SenseManager({ onEvent: () => {}, staggerMs: 100 })
      .register(failing('one'))
      .register(failing('two'));

    manager.start();
    await vi.advanceTimersByTimeAsync(14_100);
    await manager.stop();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(calls.filter(([id]) => id === 'one').map(([, t]) => t)).toEqual([0, 2000, 6000, 14_000]);
    expect(calls.filter(([id]) => id === 'two').map(([, t]) => t)).toEqual([100, 2100, 6100, 14_100]);
  });

  it('honors retryAfterMs and times out a hung poll', async () => {
    const manager = new SenseManager({ onEvent: () => {} })
      .register(
        fakeSense(async () => {
          throw new SenseError('rate limited', 30_000);
        }),
      )
      .register(fakeSense(() => new Promise<V3Event[]>(() => {}), { id: 'hung', timeoutMs: 5 }));

    const health = await manager.pollAllNow();
    expect(manager.nextDelayMs('fake')).toBe(30_000);
    expect(health[1].lastError).toContain('timed out');
  });

  it('plugs into the daemon sense contract via start(emit) and stop()', async () => {
    const got: string[] = [];
    const manager = new SenseManager({ minDelayMs: 1 }).register(fakeSense(async () => [event('d')]));
    await expect(manager.pollAllNow()).rejects.toThrow('onEvent');

    const daemonSense: V3Sense = manager;
    await daemonSense.start(async (ev) => {
      got.push(ev.id);
      return undefined as never;
    });
    await manager.pollAllNow();
    await daemonSense.stop();
    expect(got).toEqual(['d']);
  });

  it('commits only after delivery, retries, then dead-letters a poison event', async () => {
    const stateDir = tempDir();
    let commits = 0;
    let attempts = 0;
    const manager = new SenseManager({
      stateDir,
      onEvent: () => {
        attempts++;
        throw new Error('engine down');
      },
    }).register(
      fakeSense(async (ctx) => {
        ctx.onDelivered(() => {
          commits++;
        });
        return [event('poison')];
      }),
    );

    await manager.pollAllNow();
    await manager.pollAllNow();
    expect(commits).toBe(0);
    expect((await manager.pollAllNow())[0].status).toBe('degraded');
    await manager.pollAllNow();

    expect(attempts).toBe(3);
    expect(commits).toBe(2);
    expect(fs.readFileSync(path.join(stateDir, 'senses-dropped.jsonl'), 'utf8')).toContain('poison');
  });
});

const OWNER = 4242;

const pendingApproval: PendingHuman = {
  runId: 'run_abc',
  stepId: 'human_1',
  question: 'Approve: rebook flight?',
  event: event('origin'),
  refs: {},
  createdAt: '2026-11-29T11:00:00.000Z',
};

function update(
  id: number,
  text: string,
  extra: Partial<NonNullable<TelegramUpdate['message']>> = {},
): TelegramUpdate {
  return {
    update_id: id,
    message: {
      message_id: id * 10,
      date: NOW.getTime() / 1000,
      text,
      chat: { id: OWNER },
      from: { id: OWNER },
      ...extra,
    },
  };
}

describe('Telegram sense', () => {
  it('maps only owner messages and advances the offset past ignored ones', () => {
    const { events, nextOffset } = parseTelegramUpdates(
      [
        update(1, 'hello'),
        update(2, 'let me in', { from: { id: 999 } }),
        update(3, 'wrong chat', { chat: { id: -100 } }),
        update(4, 'bot', { from: { id: OWNER, is_bot: true } }),
        { update_id: 5 },
      ],
      { ownerChatId: OWNER },
    );
    expect(nextOffset).toBe(6);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: 'tg_4242_10',
      source: 'telegram',
      actor: 'owner',
      from: 'owner',
      body: 'hello',
      at: NOW.toISOString(),
    });
  });

  it('detects approval replies conservatively', () => {
    const approvalFor = (u: TelegramUpdate, pending = [pendingApproval]) =>
      parseTelegramUpdates([u], { ownerChatId: OWNER, pending }).events[0].meta?.approval;
    const reply = (text: string) => ({ reply_to_message: { message_id: 1, text } });
    const second = { ...pendingApproval, runId: 'run_def', question: 'Send the email?' };

    expect(approvalFor(update(1, 'Yes!'))).toMatchObject({ answer: true, matchedBy: 'bare' });
    expect(approvalFor(update(1, '/deny run_def'), [pendingApproval, second])).toMatchObject({
      runId: 'run_def',
      answer: false,
      matchedBy: 'run-id',
    });
    expect(approvalFor(update(1, 'no', reply('Send the email?')), [pendingApproval, second]))
      .toMatchObject({ runId: 'run_def', answer: false, matchedBy: 'reply' });
    expect(approvalFor(update(1, 'not yet', reply('Approve: rebook flight?')))).toMatchObject({
      answer: null,
    });

    expect(approvalFor(update(1, 'yes'), [pendingApproval, second])).toBeUndefined();
    expect(approvalFor(update(1, 'yes', reply('Lunch?')))).toBeUndefined();
    expect(approvalFor(update(1, 'yes', { forward_date: 1 }))).toBeUndefined();
    expect(approvalFor(update(1, 'yes', { date: Date.parse('2026-11-29T10:00:00Z') / 1000 })))
      .toBeUndefined();
  });

  it('persists the offset only on commit, sends messages and redacts the token', async () => {
    const stateDir = tempDir();
    const token = '77:SECRET';
    const bodies: Array<Record<string, unknown>> = [];
    const fetcher: TelegramFetch = async (url, init) => {
      bodies.push(JSON.parse(init.body));
      const result = url.endsWith('getUpdates') ? [update(8, 'hi')] : { message_id: 55 };
      return { status: 200, json: async () => ({ ok: true, result }) };
    };
    const make = (f = fetcher) =>
      new TelegramSense({ token, ownerChatId: OWNER, stateDir, fetcher: f });

    const commits: Array<() => void | Promise<void>> = [];
    const sense = make();
    await sense.poll(context({ onDelivered: (c) => commits.push(c) }));
    await make().poll(context());
    expect(bodies[1].offset).toBeUndefined();

    await commits[0]();
    await make().poll(context());
    expect(bodies[2]).toMatchObject({ offset: 9, timeout: 0 });

    expect(await sense.sendMessage('x'.repeat(5000))).toEqual({ messageIds: [55, 55] });

    const broken = make(async (url) => {
      throw new Error(`cannot reach ${url}`);
    });
    await expect(broken.poll(context())).rejects.toThrow('bot<token>/getUpdates');
  });
});

describe('Repos sense', () => {
  const run: CommandRunner = async (_command, args) => {
    const repo = args[args.indexOf('-C') + 1];
    if (repo.endsWith('bad')) throw new Error('fatal: not a git repository');
    const stdout = args.includes('log')
      ? 'bbb222\x1fAda\x1f2026-11-29T10:00:00Z\x1fSecond\naaa111\x1fAda\x1f2026-11-28T10:00:00Z\x1fFirst'
      : ' M file.ts\n';
    return { stdout, stderr: '' };
  };

  it('isolates a failing repo and still reports the healthy one', async () => {
    const got: V3Event[] = [];
    const manager = new SenseManager({ onEvent: (ev) => got.push(ev) }).register(
      new ReposSense({ repos: ['/x/good', '/x/bad'], run }),
    );
    const [health] = await manager.pollAllNow();

    expect(got.map((e) => e.subject)).toEqual([
      'good: First',
      'good: Second',
      'good: 1 uncommitted change(s)',
    ]);
    expect(health).toMatchObject({ status: 'degraded', consecutiveFailures: 0 });
    expect(health.lastError).toContain('bad: fatal: not a git repository');
  });

  it('fails the poll when every repo fails', async () => {
    const sense = new ReposSense({ repos: ['/x/bad'], run });
    await expect(sense.poll(context())).rejects.toThrow('not a git repository');
  });
});

describe('Gmail, calendar and active-app senses', () => {
  it('maps unread mail from the first installed CLI', async () => {
    const tried: string[] = [];
    const run: CommandRunner = async (command) => {
      tried.push(command);
      if (command === 'gog') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      const messages = [{ id: 'm1', from: 'a@example.com', subject: 'Hi', snippet: 'There' }];
      return { stdout: JSON.stringify({ messages }), stderr: '' };
    };
    const events = await new GmailSense({ fetcher: createGmailCliFetcher({ run }) }).poll(context());
    expect(tried).toEqual(['gog', 'gmail']);
    expect(events[0]).toMatchObject({ id: 'gmail_m1', source: 'gmail', subject: 'Hi', body: 'There' });
  });

  it('emits only upcoming calendar events', async () => {
    const entry = (id: string, start: string, end: string) => ({ id, title: id, start, end });
    const sense = new CalendarSense({
      fetcher: async () => [
        entry('past', '2026-11-29T09:00:00Z', '2026-11-29T10:00:00Z'),
        entry('soon', '2026-11-29T13:00:00Z', '2026-11-29T14:00:00Z'),
        entry('far', '2026-12-09T13:00:00Z', '2026-12-09T14:00:00Z'),
      ],
    });
    const events = await sense.poll(context());
    expect(events.map((e) => e.subject)).toEqual(['soon']);
    expect(events[0].source).toBe('calendar');
  });

  it('emits only on app switch', async () => {
    const apps = ['Safari', 'Safari', 'Terminal', 'Terminal'];
    const got: V3Event[] = [];
    const manager = new SenseManager({ onEvent: (ev) => got.push(ev) }).register(
      new ActiveAppSense({ fetcher: async () => ({ name: apps.shift()! }) }),
    );
    for (let i = 0; i < 4; i++) await manager.pollAllNow();
    expect(got.map((e) => e.subject)).toEqual(['Switched to Terminal']);
    expect(parseLsappinfo('"Safari" ASN:0x0-0x1: (in front) \n    bundleID="com.apple.Safari"\n'))
      .toEqual({ name: 'Safari', bundleId: 'com.apple.Safari' });
  });
});
