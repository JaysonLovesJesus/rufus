import { randomUUID } from 'node:crypto';
import { openStore } from './store.ts';

/** A way to check something real. */
export interface Measure {
  what: string;
  unit: string;
  better: 'higher' | 'lower';
  /** Only set if the owner gave this number. */
  goal?: number;
  /** A look command that prints the number. Without it, the owner gives the number. */
  command?: string;
  /** How often to check again. */
  everyHours?: number;
}

export interface Reading {
  at: string;
  value: number;
}

/** Something real that Rufus found, and the event it came from. */
export interface Found {
  what: string;
  from: string;
}

/** Something the owner wants, or something that helps with the branch above it. */
export interface Branch {
  id: string;
  /** null means the owner chose this direction. */
  parent: string | null;
  want: string;
  /** Rufus can't change the owner's branches. */
  by: 'owner' | 'rufus';
  /** What the owner said, or Rufus's guess about how this helps the branch above. */
  why: string;
  found: Found[];
  measure?: Measure;
  readings: Reading[];
  checkedAt?: string;
  /** What's in the way. It's something to get past, not a reason to stop. */
  need?: string;
  thoughtAt?: string;
  /** When to come back to this, or 'owner' if it needs the owner first. */
  waitUntil?: string;
  /** What the owner wants changed, so look at this again. */
  lookAgain?: true;
}

/** What the owner wants now. The log shows what happened. */
export function openTree(directory: string) {
  const store = openStore<Branch[]>(directory, 'tree', () => []);
  const fill = (tree: Branch[]) => {
    for (const branch of tree) branch.found ??= [];
    return tree;
  };
  return {
    read: () => fill(store.read()),
    /** Return undefined to leave the tree alone. */
    change: <R>(edit: (tree: Branch[]) => R | undefined) => store.change(tree => edit(fill(tree))),
  };
}

export const childrenOf = (tree: Branch[], id: string | null) => tree.filter(branch => branch.parent === id);

/** Everything below a branch. */
export function under(tree: Branch[], id: string): Branch[] {
  return childrenOf(tree, id).flatMap(child => [child, ...under(tree, child.id)]);
}

/** From the owner's direction down to this branch. */
export function pathTo(tree: Branch[], branch: Branch): Branch[] {
  const above = tree.find(candidate => candidate.id === branch.parent);
  return above ? [...pathTo(tree, above), branch] : [branch];
}

function find(tree: Branch[], id: string): Branch {
  const branch = tree.find(candidate => candidate.id === id);
  if (!branch) throw new Error("That branch isn't in the tree.");
  return branch;
}

export function addBranch(tree: Branch[], parent: string | null, want: string, by: Branch['by'], why: string): Branch {
  if (parent !== null) find(tree, parent);
  else if (by === 'rufus') throw new Error('Only the owner can choose a direction.');
  if (!want.trim()) throw new Error('Say what you want.');
  const same = childrenOf(tree, parent).find(branch => branch.want.trim().toLowerCase() === want.trim().toLowerCase());
  if (same) {
    if (by === 'rufus') throw new Error('That branch is already there.');
    return Object.assign(same, { by, why }); // the owner wants it too, so it's theirs now
  }
  const branch: Branch = { id: randomUUID().slice(0, 8), parent, want: want.trim(), by, why, found: [], readings: [] };
  tree.push(branch);
  return branch;
}

/** The owner changed what they want. What Rufus knew may not fit, and neither may anything below it. */
export function changeBranch(tree: Branch[], id: string, want: string, why: string): Branch {
  const branch = find(tree, id);
  if (!want.trim()) throw new Error('Say what you want.');
  Object.assign(branch, { want: want.trim(), why, by: 'owner', found: [], readings: [] });
  delete branch.measure;
  delete branch.need;
  for (const changed of [branch, ...under(tree, id)]) {
    changed.lookAgain = true;
    delete changed.waitUntil;
  }
  return branch;
}

/** Remove a branch and everything below it. */
export function removeBranch(tree: Branch[], id: string): Branch[] {
  const removed = [find(tree, id), ...under(tree, id)];
  for (const branch of removed) tree.splice(tree.indexOf(branch), 1);
  return removed;
}

export function addReading(tree: Branch[], id: string, reading: Reading): Branch {
  const branch = find(tree, id);
  if (!branch.measure) throw new Error("Rufus hasn't chosen how to measure this yet.");
  if (!Number.isFinite(reading.value)) throw new Error('A reading has to be a number.');
  // Something changed, so it's worth thinking about again.
  if (branch.readings.at(-1)?.value !== reading.value) delete branch.waitUntil;
  branch.readings.push(reading);
  delete branch.need;
  return branch;
}

const isBetter = (measure: Measure, value: number, than: number) => measure.better === 'higher' ? value > than : value < than;

export function isMet({ measure, readings }: Branch): boolean {
  const value = readings.at(-1)?.value;
  return measure?.goal !== undefined && value !== undefined && !isBetter(measure, measure.goal, value);
}

/** Branches that got closer when the nearest measured branch above them didn't. */
export function notHelping(tree: Branch[]): { branch: Branch; above: Branch }[] {
  return tree.flatMap(branch => {
    const first = branch.readings[0], latest = branch.readings.at(-1);
    if (!branch.measure || !first || !latest || !isBetter(branch.measure, latest.value, first.value)) return [];
    const above = pathTo(tree, branch).slice(0, -1).filter(candidate => candidate.measure && candidate.readings.length).at(-1);
    if (!above?.measure || isMet(above)) return [];
    const before = above.readings.filter(reading => reading.at <= first.at).at(-1) ?? above.readings[0];
    const after = above.readings.at(-1)!;
    // It's too soon to tell until the branch above has been measured again.
    if (after === before || after.at < latest.at || isBetter(above.measure, after.value, before.value)) return [];
    return [{ branch, above }];
  });
}

/** What this branch needs next. */
export function nextFor(tree: Branch[], branch: Branch): string {
  const { found, readings } = branch;
  if (branch.lookAgain) return 'What the owner wants changed here or above. Find out what still fits.';
  const stuck = notHelping(tree).filter(({ above }) => above.id === branch.id);
  if (stuck.length) return `These got closer, but this didn't: ${stuck.map(item => item.branch.want).join('; ')}. Find out why. It may just be too soon.`;
  if (!found.length) return "Understand this first. Find out what's real and what the owner means.";
  if (!readings.length) return branch.need ? `Get past this: ${branch.need}` : 'Get a real reading, or break this down if it can\'t be measured directly.';
  return 'Close the gap. Try something, then check whether it really helped.';
}

/** Choose what to work on. Changes come first, then whatever he hasn't thought about for the longest. */
export function chooseBranch(tree: Branch[], now: number): Branch | undefined {
  const stuck = new Set(notHelping(tree).map(({ above }) => above.id));
  return tree.filter(branch => !isMet(branch) && branch.waitUntil !== 'owner' && !(branch.waitUntil && Date.parse(branch.waitUntil) > now))
    .map(branch => ({ branch, changed: branch.lookAgain || stuck.has(branch.id), depth: pathTo(tree, branch).length }))
    .sort((left, right) => Number(right.changed) - Number(left.changed)
      || (left.branch.thoughtAt ?? '').localeCompare(right.branch.thoughtAt ?? '') || left.depth - right.depth)[0]?.branch;
}

export interface Plan {
  found?: Found[];
  branches: { want: string; why: string }[];
  remove: string[];
  measure?: Measure;
  need?: string;
}

const short = (value: unknown, max: number) =>
  typeof value === 'string' && value.trim() && value.trim().length <= max ? value.trim() : undefined;

/** Read AI's changes to the tree and leave out anything that isn't valid. */
export function readPlan(value: unknown): Plan {
  const plan = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const pairs = (items: unknown[], first: string, second: string) => items.flatMap(item => {
    const one = short((item as Record<string, unknown> | null)?.[first], 300), two = short((item as Record<string, unknown> | null)?.[second], 300);
    return one && two ? [[one, two]] : [];
  });
  const list = (items: unknown) => Array.isArray(items) ? items : [];
  const raw = (plan.measure ?? {}) as Partial<Measure>;
  const what = short(raw.what, 300), unit = short(raw.unit, 40), command = short(raw.command, 3000);
  // If there's a command but it isn't valid, don't ask the owner for the number instead.
  const measure: Measure | undefined = what && unit && (raw.better === 'higher' || raw.better === 'lower') && (raw.command === undefined || command) ? {
    what, unit, better: raw.better,
    ...(typeof raw.goal === 'number' ? { goal: raw.goal } : {}),
    ...(command ? { command, everyHours: typeof raw.everyHours === 'number' && raw.everyHours >= 1 ? raw.everyHours : 24 } : {}),
  } : undefined;
  return {
    found: Array.isArray(plan.found) ? pairs(plan.found, 'what', 'from').map(([what, from]) => ({ what, from })) : undefined,
    branches: pairs(list(plan.branches), 'want', 'why').map(([want, why]) => ({ want, why })),
    remove: list(plan.remove).filter((id): id is string => typeof id === 'string'), measure, need: short(plan.need, 300),
  };
}

/**
 * Update the tree after thinking about one branch. value is what the measurement command printed.
 * isReal checks that something Rufus found came from something that really happened.
 */
export function applyPlan(tree: Branch[], id: string, plan: Plan, at: string, isReal: (from: string) => boolean, value?: number) {
  const branch = find(tree, id);
  const added: string[] = [], removed: string[] = [], skipped: string[] = [];

  // This replaces the old list, so anything that isn't true anymore can be taken out.
  if (plan.found) {
    const before = branch.found;
    branch.found = plan.found.filter(({ what, from }) => isReal(from) || before.some(old => old.what === what && old.from === from));
    if (branch.found.length < plan.found.length) skipped.push("Some of what you found didn't come from anything that happened.");
  }

  // Rufus can only remove his own branches, and only below this one.
  for (const unwanted of plan.remove) {
    const below = under(tree, id).find(candidate => candidate.id === unwanted);
    if (below && [below, ...under(tree, below.id)].every(candidate => candidate.by === 'rufus')) removed.push(...removeBranch(tree, below.id).map(({ want }) => want));
    else skipped.push(`You can't remove ${unwanted}.`);
  }

  const understood = branch.found.length > 0;
  if (!understood && (plan.measure || plan.branches.length)) skipped.push('Find something real about this before measuring it or breaking it down.');

  // Keep a measurement that works, unless the owner changed what they want. A new command has to print a real number.
  let measured: number | undefined;
  if (plan.measure && understood) {
    if (branch.readings.length && !branch.lookAgain) skipped.push('This already has a measurement that works.');
    else if (plan.measure.command && value === undefined) skipped.push("The measurement command didn't print one number.");
    else {
      const { goal, ...measure } = plan.measure;
      // Only use a goal if that number is in the owner's words for this branch.
      const ownersNumbers = branch.by === 'owner' ? `${branch.want} ${branch.why}`.match(/\d+(?:\.\d+)?/g)?.map(Number) ?? [] : [];
      branch.measure = goal !== undefined && ownersNumbers.includes(goal) ? { ...measure, goal } : measure;
      branch.readings = []; // numbers from different measurements can't be compared
      if (measure.command && value !== undefined) {
        addReading(tree, id, { at, value });
        branch.checkedAt = at;
        measured = value;
      }
    }
  }

  if (plan.branches.length && understood) {
    // If he knows what to measure on his own branch, he needs a real reading first. Otherwise, he'd be adding guesses to guesses.
    if (branch.by === 'rufus' && branch.measure && !branch.readings.length) skipped.push('Get a real reading before breaking down your own branch.');
    else if (childrenOf(tree, id).some(child => child.by === 'owner')) skipped.push('The owner broke this down, so work on the branches below it.');
    else {
      for (const { want, why } of plan.branches) {
        if (tree.some(candidate => candidate.want.toLowerCase() === want.toLowerCase())) skipped.push(`"${want}" is already in the tree.`);
        else added.push(addBranch(tree, id, want, 'rufus', why).want);
      }
    }
  }

  if (branch.readings.length) delete branch.need;
  else if (plan.need) branch.need = plan.need;
  if (understood) delete branch.lookAgain;
  branch.thoughtAt = at;
  return { want: branch.want, found: branch.found.length, added, removed, measured, need: branch.need, skipped };
}

/** Change the tree only if the owner's own words support it. */
export function applyOwnerChange(tree: Branch[], messages: string[], change: unknown, at: string): string | undefined {
  const { kind, id, parent, want, quote, value } = (change && typeof change === 'object' ? change : {}) as Record<string, unknown>;
  if (typeof quote !== 'string' || !quote.trim() || !messages.some(message => message.includes(quote))) return;
  const newWant = short(want, 300) ?? '';
  if (kind === 'add' && (parent === null || typeof parent === 'string')) return `Added: ${addBranch(tree, parent, newWant, 'owner', quote).want}`;
  if (typeof id !== 'string') return;
  if (kind === 'change') return `Changed to: ${changeBranch(tree, id, newWant, quote).want}`;
  // Removing takes everything below it, so a word or two isn't enough.
  if (kind === 'remove' && quote.trim().length >= 12) return `Removed: ${JSON.stringify(removeBranch(tree, id))}`;
  if (kind === 'reading' && typeof value === 'number' && quote.match(/-?\d+(?:\.\d+)?/g)?.some(text => Number(text) === value)) {
    return `Reading for "${addReading(tree, id, { at, value }).want}": ${value}`;
  }
}

export function nowFor({ measure, readings, need }: Branch): string {
  const reading = readings.at(-1);
  if (measure && reading) return `${reading.value} ${measure.unit} (${measure.what})`;
  return need ? `not measured yet. Working on: ${need}` : 'not measured yet';
}

/** A short outline of the whole tree. */
export function outline(tree: Branch[], parent: string | null = null, depth = 0): string {
  return childrenOf(tree, parent).flatMap(branch => {
    const { measure, readings } = branch;
    const status = isMet(branch) ? 'met' : readings.length ? `${readings.at(-1)!.value} ${measure?.unit}` : branch.found.length ? 'not measured' : 'not understood';
    return [`${'  '.repeat(depth)}${branch.id} ${branch.want} (${branch.by}, ${status})`, outline(tree, branch.id, depth + 1)].filter(Boolean);
  }).join('\n');
}

/** Show the tree so it's easy to read. */
export function showTree(tree: Branch[], parent: string | null = null, depth = 0): string {
  return childrenOf(tree, parent).map(branch => {
    const indent = '  '.repeat(depth);
    const goal = branch.measure && (branch.measure.goal === undefined ? branch.measure.better : `${branch.measure.goal} ${branch.measure.unit}`);
    const lines = [
      `${indent}${branch.want}${branch.by === 'rufus' ? ' (Rufus)' : ''}${isMet(branch) ? ' ✓' : ''}`,
      `${indent}  now:  ${nowFor(branch)}`,
      ...(goal ? [`${indent}  want: ${goal}`] : []),
      ...branch.found.map(({ what }) => `${indent}  found: ${what}`),
      ...(branch.waitUntil ? [`${indent}  waiting ${branch.waitUntil === 'owner' ? 'for you' : 'until ' + branch.waitUntil}`] : []),
      `${indent}  id:   ${branch.id}`,
    ];
    const below = showTree(tree, branch.id, depth + 1);
    return lines.join('\n') + '\n' + (below ? '\n' + below : '');
  }).join('\n');
}
