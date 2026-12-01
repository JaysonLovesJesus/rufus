import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { parseLook } from './macos.ts';
import { openTime, trackTime, type Look } from './time.ts';

const start = Date.parse('2026-01-01T23:59:00.000Z');
const seconds = (count: number) => start + count * 1000;
const video: Look = { app: 'Browser', site: 'video.example', away: false };
const notes: Look = { app: 'Notes', away: false };
const temporary = () => mkdtemp(join(tmpdir(), 'rufus-time-test-'));

afterEach(() => { vi.useRealTimers(); });

it('counts real time, but not when nobody can see the screen or he missed what happened', async () => {
  const directory = await temporary();
  try {
    const time = openTime(directory);
    expect(time.read()).toEqual([]);
    time.add(video, seconds(0));
    time.add(video, seconds(30)); // 30 seconds of video
    time.add(notes, seconds(60)); // another 30 seconds of video, up to the change
    time.add({ ...notes, away: true }, seconds(75)); // 15 seconds of notes
    time.add(video, seconds(90)); // locked, so this doesn't count
    time.add(video, seconds(500)); // it was asleep or not running, so this doesn't count
    time.add(undefined, seconds(510)); // 10 seconds of video
    time.add(video, seconds(520)); // the last look failed, so this doesn't count
    time.add(video, seconds(515)); // the clock went backward
    time.save();
    time.save(); // saving again doesn't count it twice
    time.add(video, seconds(530)); // 15 more seconds
    time.save();
    const saved = openTime(directory).read();
    expect(saved.map(({ hour, app, site, minutes }) => [hour, app, site, Math.round(minutes * 60)])).toEqual([
      ['2026-01-01T23:00:00.000Z', 'Browser', 'video.example', 60],
      ['2026-01-02T00:00:00.000Z', 'Notes', undefined, 15],
      ['2026-01-02T00:00:00.000Z', 'Browser', 'video.example', 25],
    ]);
    expect((await stat(join(directory, 'time'))).mode & 0o777).toBe(0o700);
    expect((await stat(join(directory, 'time', '2026-01-01.json'))).mode & 0o777).toBe(0o600);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('only keeps the app and website, and treats an unclear screen as away', () => {
  expect(parseLook({ app: 'Browser', title: 'Private title', url: 'https://www.example.com/private?secret=1', away: false }))
    .toEqual({ app: 'Browser', site: 'example.com', away: false });
  expect(parseLook({ app: 'Notes', title: 'Private', url: '', away: true })).toEqual({ app: 'Notes', away: true });
  expect(parseLook({ app: 'Notes', title: '' }).away).toBe(true);
});

it('runs on its own, saves when it stops, and reports a problem once', async () => {
  vi.useFakeTimers({ now: start });
  const directory = await temporary();
  try {
    const onError = vi.fn();
    const controller = new AbortController();
    let fail = false;
    const look = async () => { if (fail) throw new Error('Private error'); return video; };
    const stop = trackTime({ directory, look, signal: controller.signal, onError });
    await vi.advanceTimersByTimeAsync(40_000); // 4 looks, with 10 seconds between them
    fail = true;
    await vi.advanceTimersByTimeAsync(20_000); // counts 10 seconds up to the first failed look
    fail = false;
    await vi.advanceTimersByTimeAsync(20_000); // only counts between the next two good looks
    stop();
    expect(openTime(directory).read().reduce((sum, { minutes }) => sum + minutes * 60, 0)).toBeCloseTo(50);
    expect(onError.mock.calls).toEqual([["Can't save how long things are used right now."]]);
    expect(await readFile(join(directory, 'time', '2026-01-01.json'), 'utf8')).not.toContain('title');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
