import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { openInputs, watchScreen } from './inputs.ts';
import { openLog, type Event } from './log.ts';
import { parseScreen, type Screen } from './macos.ts';

const temporary = () => mkdtemp(join(tmpdir(), 'rufus-inputs-test-'));
const video: Screen = { app: 'Browser', title: 'A video', url: 'https://video.example/watch', away: false };
const notes: Screen = { app: 'Notes', title: 'Verbs', away: false };

it('saves everything that happens, even after a crash', async () => {
  const directory = await temporary();
  try {
    let time = Date.parse('2026-01-01T23:59:00.000Z');
    const log = openLog(directory, () => time);
    const first = log.add({ kind: 'said', by: 'owner', text: 'Hi' });
    const file = join(directory, 'log', '2026-01-01.jsonl');
    await writeFile(file, await readFile(file, 'utf8') + '\n{"kind":"sa');
    time += 120_000;
    log.add({ kind: 'started' });
    expect(openLog(directory, () => time).recent).toEqual([first, expect.objectContaining({ kind: 'started' })]);
    expect((await readdir(join(directory, 'log'))).sort()).toEqual(['2026-01-01.jsonl', '2026-01-02.jsonl']);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    time += 3 * 24 * 3_600_000;
    log.add({ kind: 'started' });
    expect(log.recent).toHaveLength(1); // older events are still in the files
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('counts real screen time, but not when the screen is away or he missed what happened', async () => {
  const directory = await temporary();
  try {
    const log = openLog(directory);
    const screen = watchScreen(log);
    const look = (seconds: number, value?: Screen) => screen.add(value, seconds * 1000);
    look(0, video); look(20, video); look(40, notes); // 40 seconds of video
    look(50, { ...notes, away: true }); look(70, video); // 10 seconds of notes, then away
    look(500, video); look(510, undefined); // it was asleep, then 10 seconds of video before a failed look
    look(520, notes); look(540, notes); look(560, notes); look(580, notes); look(590, notes);
    screen.save();
    screen.save();
    expect(log.recent.map((event: Event) => event.kind === 'screen' && [event.title, event.seconds]))
      .toEqual([['A video', 40], ['Verbs', 10], ['A video', 10], ['Verbs', 60], ['Verbs', 10]]);
    expect(log.recent[0]).toMatchObject({ url: 'https://video.example/watch', from: new Date(0).toISOString() });
    expect(parseScreen({ app: 'Notes', title: '' }).away).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('brings in messages, approvals, what he sees and one note about each problem', async () => {
  vi.useFakeTimers({ now: Date.parse('2026-01-01T12:00:00.000Z') });
  const directory = await temporary();
  const controller = new AbortController();
  try {
    const log = openLog(directory);
    const at = (seconds: number) => ({ updateId: 1, messageId: 1, at: new Date(Date.now() + seconds * 1000).toISOString() });
    const polls = [
      { cursor: { botId: '1', nextOffset: 2 }, controls: [{ ...at(-900), kind: 'approval' as const, approvalId: 'old', approved: true }],
        observations: [{ ...at(-900), app: 'Telegram', title: 'Already answered' }, { ...at(0), app: 'Telegram', title: 'Hi' }, { ...at(0), app: 'Telegram', title: 'Forwarded', forwarded: true as const }] },
      { cursor: { botId: '1', nextOffset: 3 }, observations: [{ ...at(0), app: 'Telegram', title: 'Shared location', location: true as const, detail: 'Somewhere' }],
        controls: [{ ...at(0), kind: 'approval' as const, approvalId: 'yes', approved: true }, { ...at(0), kind: 'approval' as const, approvalId: 'missing', approved: false }, { ...at(0), kind: 'status' as const }] },
    ];
    const telegram = {
      poll: vi.fn(async (cursor: unknown) => polls.shift() ?? { cursor: cursor as never, observations: [], controls: [] }),
      sendMessage: vi.fn(async (_text: string, _signal?: AbortSignal) => ({ messageId: 1 })), probe: vi.fn(), discoverChatIds: vi.fn(),
    };
    const answer = vi.fn((id: string) => id === 'yes');
    const source = { id: 'yab:history', poll: vi.fn(async (cursor: unknown) => ({ cursor: 1, observations: cursor ? [] : [{ app: 'Yab', title: 'Page', detail: 'A title' }] })) };
    const broken = { id: 'files:x', poll: async () => { throw new Error('Private path'); } };
    const inputs = openInputs({ directory, log, signal: controller.signal, look: async () => notes, sources: [source, broken], telegram, answer, status: () => 'Fine.' });
    await vi.advanceTimersByTimeAsync(31_000);
    inputs.close();
    const found = (kind: string) => log.recent.filter(event => event.kind === kind);
    expect(found('said')).toMatchObject([{ text: 'Hi', by: 'owner' }, { text: 'Forwarded', forwarded: true }]);
    expect(found('seen')).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: 'yab', detail: 'A title' }), expect.objectContaining({ source: 'phone', location: true }),
    ]));
    expect(found('seen')).toHaveLength(2);
    expect(answer.mock.calls).toEqual([['yes', true], ['missing', false]]);
    expect(telegram.sendMessage.mock.calls.map(([text]) => text)).toEqual(['On it.', "There's nothing waiting with that ID.", 'Fine.']);
    expect(telegram.poll.mock.calls.at(-1)![0]).toEqual({ botId: '1', nextOffset: 3 });
    expect(found('problem').map(event => event.kind === 'problem' && event.what)).toEqual(["Can't check files right now."]);
    expect(found('screen')).toMatchObject([{ title: 'Verbs', seconds: 30 }]);
    expect(inputs.screen()).toEqual(notes);
  } finally {
    controller.abort();
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  }
});
