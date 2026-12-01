import { mkdtempSync, mkdirSync, rmSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  addBranch, addReading, applyOwnerChange, applyPlan, changeBranch, chooseBranch, isMet, nextFor, notHelping, openTree, readPlan, removeBranch, showTree,
  type Branch, type Measure, type Plan,
} from './tree.ts';

const day = 24 * 3_600_000;
const start = Date.parse('2026-01-01T00:00:00.000Z');
const at = (days: number) => new Date(start + days * day).toISOString();
const minutes: Measure = { what: 'longest conversation', unit: 'minutes', better: 'higher' };
const real = [{ what: 'They want to talk with their neighbor', from: 'real' }];
const plan = (values: Partial<Plan> = {}): Plan => ({ branches: [], remove: [], ...values });
const apply = (tree: Branch[], id: string, values: Partial<Plan>, when = at(0), value?: number) =>
  applyPlan(tree, id, plan(values), when, from => from === 'real', value);

function direction(want = 'Speak Spanish') {
  const tree: Branch[] = [];
  return { tree, top: addBranch(tree, null, want, 'owner', want) };
}

it('keeps the tree private, even if something crashed while changing it', () => {
  const directory = mkdtempSync(join(tmpdir(), 'rufus-tree-'));
  try {
    const tree = openTree(directory);
    mkdirSync(join(directory, 'tree.lock'));
    utimesSync(join(directory, 'tree.lock'), 0, 0);
    tree.change(branches => addBranch(branches, null, 'Speak Spanish', 'owner', 'x'));
    expect(() => tree.change(branches => removeBranch(branches, 'missing'))).toThrow("isn't in the tree");
    expect(openTree(directory).read()).toMatchObject([{ want: 'Speak Spanish', found: [] }]);
    expect(statSync(join(directory, 'tree.json')).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

it('has to understand something real before measuring it or breaking it down', () => {
  const { tree, top } = direction();
  const work = { branches: [{ want: 'Understand people', why: 'x' }], measure: minutes };
  expect(apply(tree, top.id, work)).toMatchObject({ added: [], found: 0, skipped: [expect.stringContaining('Find something real')] });
  expect(apply(tree, top.id, { ...work, found: [{ what: 'A guess', from: 'made-up' }] })).toMatchObject({ added: [], found: 0 });
  expect(top.measure).toBeUndefined();
  expect(apply(tree, top.id, { ...work, found: real })).toMatchObject({ added: ['Understand people'], found: 1, skipped: [] });
  expect(top.measure).toEqual(minutes);

  // He can keep what he already found after its event is gone, but he can't change the words. Anything he leaves out is removed.
  applyPlan(tree, top.id, plan({ found: [...real, { what: 'Changed', from: 'real' }] }), at(1), () => false);
  expect(top.found).toEqual(real);
  apply(tree, top.id, { found: [] });
  expect(top.found).toEqual([]);
});

it("grows his own branches without changing the owner's or piling guesses on guesses", () => {
  const { tree, top } = direction();
  apply(tree, top.id, { found: real, branches: [{ want: 'Understand people', why: 'x' }, { want: 'speak spanish', why: 'a repeat' }] });
  const mine = tree[1];
  expect(tree.slice(1)).toMatchObject([{ want: 'Understand people', by: 'rufus' }]);
  const below = { found: real, measure: { ...minutes, what: 'time understood' }, branches: [{ want: 'Know common words', why: 'x' }], need: 'a recording' };
  expect(apply(tree, mine.id, below).skipped).toEqual([expect.stringContaining('Get a real reading')]);
  expect(mine.need).toBe('a recording');
  addReading(tree, mine.id, { at: at(1), value: 4 });
  expect(apply(tree, mine.id, below).added).toEqual(['Know common words']);
  expect(mine.need).toBeUndefined();

  const owners = addBranch(tree, mine.id, 'Talk with my neighbor', 'owner', 'x');
  const other = addBranch(tree, null, 'Play piano', 'owner', 'x');
  apply(tree, top.id, { remove: [mine.id, owners.id, other.id, top.id] });
  expect(tree).toEqual(expect.arrayContaining([top, mine, owners, other]));
  expect(apply(tree, mine.id, { branches: [{ want: 'Something else', why: 'x' }] }).added).toEqual([]);
  removeBranch(tree, owners.id);
  expect(apply(tree, top.id, { remove: [mine.id] }).removed).toEqual(['Understand people', 'Know common words']);

  expect(() => addBranch(tree, null, 'Get rich', 'rufus', 'x')).toThrow('Only the owner');
  const shared = addBranch(tree, top.id, 'Listen', 'rufus', 'x');
  expect(addBranch(tree, top.id, 'listen', 'owner', 'I want this')).toBe(shared);
  expect(shared.by).toBe('owner');
});

it("only uses real numbers and the owner's goals, and can't switch to an easier measurement", () => {
  const { tree, top } = direction('Talk for 15 minutes in Spanish');
  const command = { ...minutes, command: 'echo 10', everyHours: 24 };
  expect(apply(tree, top.id, { found: real, measure: command }).skipped).toEqual([expect.stringContaining("didn't print one number")]);
  apply(tree, top.id, { measure: { ...command, goal: 60 } }, at(0), 10);
  expect(top).toMatchObject({ readings: [{ value: 10 }], checkedAt: at(0) });
  expect(top.measure).not.toHaveProperty('goal');
  expect(apply(tree, top.id, { measure: { ...command, what: 'app streak' } }, at(1), 100).skipped).toEqual([expect.stringContaining('already has')]);

  changeBranch(tree, top.id, 'Talk for 20 minutes', 'I want 20 minutes now');
  expect(top).toMatchObject({ found: [], readings: [], lookAgain: true });
  apply(tree, top.id, { found: real, measure: { ...command, goal: 20 } }, at(2), 20);
  expect([top.measure?.goal, top.lookAgain, isMet(top)]).toEqual([20, undefined, true]);
  addReading(tree, top.id, { at: at(3), value: 19 });
  expect(isMet(top)).toBe(false); // it opens again if things get worse
  const mine = addBranch(tree, top.id, 'Practice 4 times', 'rufus', 'x');
  apply(tree, mine.id, { found: real, measure: { ...command, goal: 4 } }, at(3), 1);
  expect(mine.measure).not.toHaveProperty('goal');
  expect(() => addReading(tree, addBranch(tree, top.id, 'New', 'owner', 'x').id, { at: at(4), value: 1 })).toThrow("hasn't chosen");
  expect(() => addReading(tree, top.id, { at: at(4), value: NaN })).toThrow('has to be a number');
});

it('looks up, starts with changes, and keeps coming back to what still needs work', () => {
  const { tree, top } = direction();
  const middle = addBranch(tree, top.id, 'Practice', 'rufus', 'x'); // not measured, so he checks the one above it
  const streak = addBranch(tree, middle.id, 'Use the app', 'rufus', 'x');
  expect(chooseBranch(tree, start)).toBe(top);
  expect(nextFor(tree, top)).toContain('Understand this first');
  top.found = middle.found = streak.found = real;
  expect(nextFor(tree, top)).toContain('Get a real reading');
  top.need = 'no records';
  expect(nextFor(tree, top)).toBe('Get past this: no records');
  top.measure = minutes;
  streak.measure = { what: 'streak', unit: 'days', better: 'higher' };
  [top, middle, streak].forEach((branch, index) => { branch.thoughtAt = at(index); });
  addReading(tree, top.id, { at: at(0), value: 0 });
  addReading(tree, streak.id, { at: at(0), value: 1 });
  addReading(tree, streak.id, { at: at(10), value: 10 });
  expect(notHelping(tree)).toEqual([]); // the one above hasn't been measured again
  addReading(tree, top.id, { at: at(10), value: 0 });
  expect(notHelping(tree)).toEqual([{ branch: streak, above: top }]);
  top.thoughtAt = at(9);
  expect(chooseBranch(tree, start)).toBe(top);
  expect(nextFor(tree, top)).toContain('Use the app');
  addReading(tree, top.id, { at: at(11), value: 5 });
  expect(chooseBranch(tree, start)).toBe(middle);
  expect(nextFor(tree, top)).toContain('Close the gap');
  top.measure = { ...minutes, better: 'lower' };
  expect(notHelping(tree)).toEqual([{ branch: streak, above: top }]);
  top.measure = minutes;

  middle.waitUntil = at(5);
  streak.waitUntil = 'owner';
  expect(chooseBranch(tree, start)).toBe(top);
  expect(chooseBranch(tree, start + 5 * day)).toBe(middle);
  addReading(tree, streak.id, { at: at(12), value: 11 });
  expect(streak.waitUntil).toBeUndefined(); // something changed
  changeBranch(tree, middle.id, 'Practice out loud', 'x');
  expect([middle.waitUntil, streak.lookAgain, top.lookAgain]).toEqual([undefined, true, undefined]);
  expect(showTree(tree)).toContain('Practice out loud');
});

it("changes the tree only when the owner's words support it", () => {
  const { tree, top } = direction();
  const change = (message: string, value: object) => applyOwnerChange(tree, [message], value, at(0));
  expect(change('How do I learn piano?', { kind: 'add', parent: null, want: 'Play piano', quote: 'I want to play piano' })).toBeUndefined();
  expect(change('I want to play piano.', { kind: 'add', parent: null, want: 'Play piano', quote: 'I want to play piano' })).toBe('Added: Play piano');
  top.measure = minutes;
  expect(change('I talked for 10 minutes', { kind: 'reading', id: top.id, value: 30, quote: '10 minutes' })).toBeUndefined();
  expect(change('I talked for 10 minutes', { kind: 'reading', id: top.id, value: 10, quote: '10 minutes' })).toContain('10');
  expect(change('no', { kind: 'remove', id: top.id, quote: 'no' })).toBeUndefined();
  expect(change('Actually, I want Italian', { kind: 'change', id: top.id, want: 'Speak Italian', quote: 'I want Italian' })).toBe('Changed to: Speak Italian');
  expect(change("I don't want that anymore", { kind: 'remove', id: top.id, quote: "I don't want that anymore" })).toContain('Removed');
  expect(tree.map(({ want }) => want)).toEqual(['Play piano']);
});

it("leaves out anything in AI's plan that isn't valid", () => {
  const empty = { found: undefined, branches: [], remove: [], measure: undefined, need: undefined };
  expect(readPlan(null)).toEqual(empty);
  expect(readPlan({ found: 'x', branches: [null, { want: 'No reason' }], remove: ['id', 3], measure: { ...minutes, better: 'sideways' }, need: 7 })).toEqual({ ...empty, remove: ['id'] });
  expect(readPlan({ measure: { ...minutes, command: 'x'.repeat(5000) } }).measure).toBeUndefined();
  expect(readPlan({ measure: { ...minutes, command: 'echo 1' } }).measure).toMatchObject({ command: 'echo 1', everyHours: 24 });
});
