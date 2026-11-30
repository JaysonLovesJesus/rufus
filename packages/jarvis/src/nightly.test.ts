import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { correct, thinkOnce } from './loop.ts';
import { briefFor, type Observation } from './mind.ts';
import { nightlyTick, readNightlyGuess } from './nightly.ts';
import { openState } from './state.ts';

test('nightly replay promotes only explicit owner feedback and revokes superseded rules', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rufus-nightly-'));
  try {
    const state = openState(directory);
    const observation = { app: 'Editor', title: 'Work', detail: 'A new task' };
    const nearMiss = { ...observation, detail: 'A different task' };
    const baseline = { doing: 'Reading', matters: 'Nothing yet', jarvis: 'Wait' };
    const expected = { doing: 'Writing', matters: 'Finishing the task', jarvis: 'Keep quiet' };
    const think = async () => baseline;
    const request = (saved: Observation) => thinkOnce({
      state, observation: saved, rateLimit: false, signal: new AbortController().signal,
      think: async () => {
        const snapshot = state.read();
        const { gapId } = briefFor(saved, snapshot.tree, []);
        return readNightlyGuess(directory, snapshot, saved, gapId) ?? think();
      },
    });
    const original = (await request(observation))!;
    const other = (await request(nearMiss))!;
    await request({ ...observation, ownerChat: true });
    correct(state, original.id, JSON.stringify(expected));
    correct(state, other.id, 'Please use better judgment.');
    const date = new Date(2026, 10, 30, 2);
    expect(nightlyTick(directory, state, new Date(2026, 10, 30, 1))).toBeUndefined();
    expect(nightlyTick(directory, state, date)).toEqual({ promoted: 1, replayed: 3 });
    expect(nightlyTick(directory, openState(directory), date)).toBeUndefined();
    expect((await request(observation))?.guess).toEqual(expected);
    expect((await request(nearMiss))?.guess).toEqual(baseline);
    expect((await request({ ...observation, ownerChat: true }))?.guess).toMatchObject(baseline);

    const file = join(directory, 'nightly-rules.ts');
    const valid = readFileSync(file, 'utf8');
    const sideEffect = join(directory, 'executed');
    writeFileSync(file, valid + 'await import("node:fs").then(fs => fs.writeFileSync(' + JSON.stringify(sideEffect) + ', ""));\n');
    expect((await request(observation))?.guess).toEqual(baseline);
    expect(existsSync(sideEffect)).toBe(false);
    writeFileSync(file, valid);

    correct(state, original.id, 'That response is no longer appropriate.');
    expect((await request(observation))?.guess).toEqual(baseline);
    expect(nightlyTick(directory, state, new Date(2026, 11, 1, 2))).toMatchObject({ promoted: 0 });
    expect(readFileSync(file, 'utf8')).toContain('= [];');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('typed teachings publish as inert TypeScript, scoped to the recorded gap and situation', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rufus-nightly-'));
  try {
    const state = openState(directory);
    const observation = { app: 'Editor', title: 'Work' };
    const baseline = { doing: 'Reading', matters: 'Nothing yet', jarvis: 'Wait' };
    const answer = { ...baseline, jarvis: 'Say "; throw new Error(\u2028oops);"' };
    const first = (await thinkOnce({
      state, observation, signal: new AbortController().signal, rateLimit: false, think: async () => baseline,
    }))!;
    correct(state, first.id, answer.jarvis, answer);
    expect(nightlyTick(directory, state, new Date(2026, 10, 30, 2))).toMatchObject({ promoted: 1, replayed: 1 });
    const snapshot = state.read();
    expect(readNightlyGuess(directory, snapshot, observation)).toEqual(answer);
    expect(readNightlyGuess(directory, snapshot, observation, 'other-gap')).toBeUndefined();
    expect(readNightlyGuess(directory, snapshot, { ...observation, detail: '' })).toBeUndefined();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
