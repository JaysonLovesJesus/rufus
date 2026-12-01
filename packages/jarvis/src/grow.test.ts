import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { applyPlan, growTree, measureTree, nextBranch, notHelping, readPlan, type Plan } from './grow.ts';
import { openState } from './state.ts';
import { openTime } from './time.ts';
import { addBranch, addReading, changeBranch, isMet, openTree, removeBranch, showTree, type Branch, type Measure } from './tree.ts';

const signal = new AbortController().signal;
const start = Date.parse('2026-01-01T00:00:00.000Z');
const day = 24 * 3_600_000;
const at = (days: number) => new Date(start + days * day).toISOString();
const minutes: Measure = { what: 'longest conversation', unit: 'minutes', better: 'higher' };
const plan = (values: Partial<Plan> = {}): Plan => ({ branches: [], remove: [], ...values });
const usual = { doing: 'x', matters: 'x', jarvis: 'x' };

async function profile() {
  const directory = await mkdtemp(join(tmpdir(), 'rufus-tree-test-'));
  return { directory, state: openState(directory), tree: openTree(directory), cleanup: () => rm(directory, { recursive: true, force: true }) };
}

function direction(want = 'Speak Spanish', why = want) {
  const tree: Branch[] = [];
  return { tree, top: addBranch(tree, null, want, 'owner', why) };
}

it('keeps the tree as it is now and what happened in separate private files', async () => {
  const { directory, tree, cleanup } = await profile();
  try {
    expect(tree.read()).toEqual([]);
    const added = tree.change(branches => ({ kind: 'add', branch: addBranch(branches, null, 'Speak Spanish', 'owner', 'x') }))!;
    tree.change(branches => ({ kind: 'remove', removed: removeBranch(branches, added.branch.id) }));
    expect(() => tree.change(branches => ({ removed: removeBranch(branches, 'missing') }))).toThrow("isn't in the tree");
    tree.change(() => undefined);
    expect(openTree(directory).read()).toEqual([]);
    const history = (await readFile(join(directory, 'tree-history.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    expect(history).toMatchObject([{ kind: 'add' }, { kind: 'remove', removed: [{ want: 'Speak Spanish' }] }]);
    expect((await stat(join(directory, 'tree.json'))).mode & 0o777).toBe(0o600);
    expect((await stat(join(directory, 'tree-history.jsonl'))).mode & 0o777).toBe(0o600);
  } finally {
    await cleanup();
  }
});

it('lets only the owner choose directions, and gives the owner a branch they want too', () => {
  const { tree, top } = direction();
  expect(() => addBranch(tree, null, 'Get rich', 'rufus', 'x')).toThrow('Only the owner');
  const mine = addBranch(tree, top.id, 'Understand people', 'rufus', 'x');
  expect(addBranch(tree, top.id, 'understand people', 'owner', 'I want this').id).toBe(mine.id);
  expect(mine.by).toBe('owner');
  expect(tree).toHaveLength(2);
});

it("grows his own branches without changing the owner's", () => {
  const { tree, top } = direction();
  applyPlan(tree, top.id, plan({ branches: [{ want: 'Speak out loud', why: 'a' }, { want: 'speak spanish', why: 'a repeat' }] }), at(0));
  expect(tree.slice(1)).toMatchObject([{ want: 'Speak out loud', by: 'rufus', parent: top.id }]);

  const mine = tree[1];
  const owners = addBranch(tree, mine.id, 'Talk with my neighbor', 'owner', 'x');
  // He can't remove his branch if the owner added something below it, or anything outside the branch he's working on.
  const other = addBranch(tree, null, 'Play piano', 'owner', 'x');
  applyPlan(tree, top.id, plan({ remove: [mine.id, owners.id, other.id, top.id] }), at(1));
  expect(tree).toEqual(expect.arrayContaining([top, mine, owners, other]));

  // If the owner broke a branch down, he only measures it.
  applyPlan(tree, mine.id, plan({ branches: [{ want: 'Something else', why: 'x' }], measure: minutes }), at(1));
  expect(tree.some(branch => branch.want === 'Something else')).toBe(false);
  expect(mine.measure).toMatchObject(minutes);

  removeBranch(tree, owners.id);
  applyPlan(tree, top.id, plan({ remove: [mine.id] }), at(2));
  expect(tree).not.toContain(mine);
});

it('gets a real reading before growing below his own branch, then keeps going', () => {
  const { tree, top } = direction();
  const branches = [{ want: 'Understand my neighbor', why: 'x' }];
  // He can break down the owner's direction before it has a reading.
  applyPlan(tree, top.id, plan({ branches, measure: minutes, need: 'the calendar' }), at(0));
  const mine = tree[1];
  expect(mine).toMatchObject({ want: 'Understand my neighbor', by: 'rufus' });

  const below = plan({ branches: [{ want: 'Know common words', why: 'x' }], measure: { ...minutes, what: 'time understood' }, need: 'a recording' });
  applyPlan(tree, mine.id, below, at(0));
  expect([tree.length, mine.need]).toEqual([2, 'a recording']);
  top.readings = [{ at: at(0), value: 1 }];
  expect(nextBranch(tree, start + day)).toBeUndefined();

  addReading(tree, mine.id, { at: at(1), value: 4 });
  expect(nextBranch(tree, start + day)).toBe(mine);
  applyPlan(tree, mine.id, below, at(1));
  expect(tree.map(branch => branch.want)).toContain('Know common words');
  tree[2].workedAt = at(1);
  expect(nextBranch(tree, start + day)).toBeUndefined();

  // If he doesn't know how to measure his branch, he can still break it down.
  const unclear = addBranch(tree, top.id, 'Feel at home with people', 'rufus', 'x');
  applyPlan(tree, unclear.id, plan({ branches: [{ want: 'Feel welcome', why: 'x' }] }), at(1));
  expect(tree.at(-1)?.parent).toBe(unclear.id);
});

it("limits Rufus's branches without using the owner's space", () => {
  const { tree, top } = direction();
  for (let index = 0; index < 98; index++) addBranch(tree, top.id, `Branch ${index}`, 'rufus', 'x');
  applyPlan(tree, tree.at(-1)!.id, plan({ branches: ['a', 'b', 'c'].map(want => ({ want, why: 'x' })) }), at(0));
  expect(tree.filter(branch => branch.by === 'rufus')).toHaveLength(100);
  addBranch(tree, null, 'Play piano', 'owner', 'x');
});

it('uses real readings, only the owner\'s goals, and finds a way to measure first when there\'s no reading', () => {
  const { tree, top } = direction('Talk for 15 minutes in Spanish');
  // The code didn't return a number, so it doesn't count.
  applyPlan(tree, top.id, plan({ measure: { ...minutes, code: 'bad' }, need: 'conversation recordings' }), at(0));
  expect(top).toMatchObject({ need: 'conversation recordings', readings: [] });
  expect(top.measure).toBeUndefined();
  expect(showTree(tree)).toContain('next: find a way to measure this');

  applyPlan(tree, top.id, plan({ measure: { ...minutes, goal: 60 } }), at(1));
  expect(top.measure).not.toHaveProperty('goal');
  expect(top.need).toBe('the owner to say: longest conversation');
  applyPlan(tree, top.id, plan({ measure: { ...minutes, goal: 15 } }), at(2));
  expect(top.measure?.goal).toBe(15);
  addReading(tree, top.id, { at: at(3), value: 10 });
  expect([top.need, isMet(top)]).toEqual([undefined, false]);
  addReading(tree, top.id, { at: at(4), value: 15 });
  expect(isMet(top)).toBe(true);
  addReading(tree, top.id, { at: at(5), value: 14 });
  expect(isMet(top)).toBe(false); // it opens again if things get worse

  // He can't switch to an easier measurement or use a goal the owner never gave for this branch.
  applyPlan(tree, top.id, plan({ measure: { what: 'app streak', unit: 'days', better: 'higher', code: 'x' } }), at(6), 100);
  expect(top.measure?.what).toBe('longest conversation');
  const mine = addBranch(tree, top.id, 'Practice 4 times', 'rufus', 'x');
  applyPlan(tree, mine.id, plan({ measure: { what: 'practice', unit: 'times', better: 'higher', goal: 4, code: 'x' } }), at(6), 2);
  expect(mine).toMatchObject({ readings: [{ value: 2 }] });
  expect(mine.measure).not.toHaveProperty('goal');
  expect(() => addReading(tree, addBranch(tree, top.id, 'New', 'owner', 'x').id, { at: at(7), value: 1 })).toThrow("hasn't chosen");
  expect(() => addReading(tree, top.id, { at: at(7), value: NaN })).toThrow('has to be a number');
});

it('looks up when a branch gets closer but the one above it does not', () => {
  const { tree, top } = direction();
  const middle = addBranch(tree, top.id, 'Practice', 'rufus', 'x'); // not measured, so he checks the one above it
  const streak = addBranch(tree, middle.id, 'Use the app', 'rufus', 'x');
  top.measure = minutes;
  streak.measure = { what: 'streak', unit: 'days', better: 'higher' };
  for (const branch of tree) branch.workedAt = at(0);
  addReading(tree, top.id, { at: at(0), value: 0 });
  addReading(tree, streak.id, { at: at(0), value: 1 });
  addReading(tree, streak.id, { at: at(10), value: 10 });
  expect(notHelping(tree)).toEqual([]); // the one above hasn't been measured again
  addReading(tree, top.id, { at: at(10), value: 0 });
  expect(notHelping(tree)).toEqual([{ branch: streak, above: top }]);
  expect(nextBranch(tree, start + 6 * day)?.id).not.toBe(top.id);
  expect(nextBranch(tree, start + 10 * day)?.id).toBe(top.id);
  addReading(tree, top.id, { at: at(11), value: 5 });
  expect(notHelping(tree)).toEqual([]);

  // Lower can be better too.
  top.measure = { ...minutes, better: 'lower' };
  expect(notHelping(tree)).toEqual([{ branch: streak, above: top }]);
});

it('works from the top down, then looks at everything again when the owner changes what they want', () => {
  const { tree, top } = direction();
  const low = addBranch(tree, addBranch(tree, top.id, 'Practice', 'rufus', 'x').id, 'Speak out loud', 'rufus', 'x');
  expect(nextBranch(tree, start)).toBe(top);
  for (const branch of tree) branch.workedAt = at(0);
  expect(nextBranch(tree, start + day)).toBeUndefined();
  expect(nextBranch(tree, start + 8 * day)).toBe(low); // it still can't be measured, so he tries again

  top.measure = minutes;
  addReading(tree, top.id, { at: at(1), value: 5 });
  changeBranch(tree, top.id, 'Speak Italian', 'I want Italian now');
  expect(top).toMatchObject({ want: 'Speak Italian', readings: [] });
  expect(top.measure).toBeUndefined();
  expect(tree.every(branch => branch.lookAgain)).toBe(true);
  expect(nextBranch(tree, start + day)).toBe(top);
  applyPlan(tree, top.id, plan(), at(1));
  expect(top.lookAgain).toBeUndefined();
});

it("leaves out anything in AI's plan that isn't valid", () => {
  const huge = 'x'.repeat(5000);
  expect(readPlan(null)).toEqual({ branches: [], remove: [], measure: undefined, need: undefined });
  expect(readPlan({
    branches: [null, { want: 'No reason' }, { want: huge, why: 'x' }, { want: ' Good ', why: ' why ' }], remove: ['id', 3],
    measure: { ...minutes, better: 'sideways' }, need: 7,
  })).toEqual({ branches: [{ want: 'Good', why: 'why' }], remove: ['id'], measure: undefined, need: undefined });
  expect(readPlan({ branches: Array.from({ length: 9 }, (_, index) => ({ want: `${index}`, why: 'x' })) }).branches).toHaveLength(6);
  expect(readPlan({ measure: { ...minutes, code: huge } }).measure).toBeUndefined();
});

it('keeps growing while Rufus is busy, uses what he sees, and skips a plan if the tree changed', async () => {
  const { state, tree, cleanup } = await profile();
  try {
    const think = vi.fn(async (_brief: unknown) => ({ ...usual, treePlan: { branches: [{ want: 'Speak out loud', why: 'x' }], measure: { ...minutes, code: 'code' } } }));
    const run = vi.fn(async () => 3);
    let time = start;
    const options = { state, think, signal, run, now: () => time };
    expect(await growTree(options)).toBeUndefined(); // the owner hasn't chosen a direction
    expect(think).not.toHaveBeenCalled();

    tree.change(branches => ({ branch: addBranch(branches, null, 'Speak Spanish', 'owner', 'x') }));
    const save = (id: string, observation: object) => state.update(() => ({
      event: { kind: 'decision', id, decision: { at: at(0), observation: { app: 'Notes', title: 'Verbs', ...observation }, guess: { ...usual, doing: 'AI guess' } } }, value: id,
    }));
    save('1', {});
    save('2', { ownerChat: true, detail: 'A private message' });
    save('3', { location: true, detail: 'A private place' });
    save('4', { forwarded: true, title: 'A forwarded message' });
    const used = openTime(state.directory);
    used.add({ app: 'Browser', site: 'example.com', away: false }, start - day);
    used.add(undefined, start - day + 15_000);
    used.save();
    // He just used AI for something else, but that doesn't stop the tree.
    state.update(() => ({ event: { kind: 'attempt', at: start }, value: true }));
    state.update(() => ({ event: { kind: 'attempt', at: start, channel: 'telegram' }, value: true }));
    expect(await growTree(options)).toMatchObject({ measured: true, added: [{ want: 'Speak out loud' }] });
    expect(run).toHaveBeenCalledWith('code', {
      seen: [{ at: at(0), app: 'Notes', title: 'Verbs' }],
      time: [{ hour: at(-1), app: 'Browser', site: 'example.com', minutes: 0.25 }],
    }, new Date(time).toISOString());
    expect(think.mock.calls[0][0]).toMatchObject({ time: { since: at(-1), lastWeek: { 'example.com': 0 } } });
    expect(JSON.stringify(think.mock.calls[0][0])).not.toMatch(/private|forwarded message|AI guess/i);
    expect(tree.read()[0].readings).toEqual([{ at: new Date(time).toISOString(), value: 3 }]);
    expect(await growTree(options)).toBeUndefined(); // the tree already had its turn
    expect(state.read()).toMatchObject({ attempts: [start], chatAttempts: [start], treeAttempts: [start] });

    time += 3 * 60_000;
    const spoken = tree.read()[1];
    expect(await growTree({ ...options, think: async () => {
      tree.change(branches => ({ branch: changeBranch(branches, spoken.id, 'Understand speech', 'x') }));
      return { ...usual, treePlan: { branches: [{ want: 'An old plan', why: 'x' }] } };
    } })).toBeUndefined();
    expect(tree.read().map(branch => branch.want)).toEqual(['Speak Spanish', 'Understand speech']);

    // If AI doesn't send a plan, the branch isn't marked as done.
    time += 3 * 60_000;
    await expect(growTree({ ...options, think: async () => usual })).rejects.toThrow("didn't return a plan");
    expect(tree.read()[1].workedAt).toBeUndefined();
  } finally {
    await cleanup();
  }
});

it('measures everything it can at the same time once a day, and leaves out failed measurements', async () => {
  const { state, tree, cleanup } = await profile();
  try {
    tree.change(branches => {
      const top = addBranch(branches, null, 'Speak Spanish', 'owner', 'x');
      const below = addBranch(branches, top.id, 'Speak out loud', 'rufus', 'x');
      const broken = addBranch(branches, top.id, 'Listen', 'rufus', 'x');
      for (const [branch, code] of [[top, 'top'], [below, 'below'], [broken, 'broken']] as const) {
        branch.measure = { ...minutes, code };
        addReading(branches, branch.id, { at: at(0), value: 1 });
      }
      return { kind: 'test' };
    });
    const run = vi.fn(async (code: string) => ({ top: 2, below: 3 })[code]);
    expect(await measureTree({ state, signal, run, now: () => start + day - 1 })).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    expect((await measureTree({ state, signal, run, now: () => start + day }))?.measured.map(({ value }) => value)).toEqual([2, 3]);
    expect(tree.read().map(({ readings }) => readings.slice(1))).toEqual([[{ at: at(1), value: 2 }], [{ at: at(1), value: 3 }], []]);
  } finally {
    await cleanup();
  }
});
