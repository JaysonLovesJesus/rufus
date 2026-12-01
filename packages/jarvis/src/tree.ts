import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** A way to check something real. */
export interface Measure {
  what: string;
  unit: string;
  better: 'higher' | 'lower';
  /** Only set if the owner gave this number. */
  goal?: number;
  /** Gets the number from what Rufus has seen. Without it, the owner gives the number. */
  code?: string;
}

export interface Reading {
  at: string;
  value: number;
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
  measure?: Measure;
  readings: Reading[];
  /** What Rufus needs so he can measure this. */
  need?: string;
  workedAt?: string;
  /** What the owner wants changed, so look at this again. */
  lookAgain?: true;
}

/** tree.json is what the owner wants now. tree-history.jsonl is what happened. */
export function openTree(directory: string) {
  const file = join(directory, 'tree.json');

  function read(): Branch[] {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as Branch[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return [];
    }
  }

  /** Change the tree and save what happened. Return undefined to leave it alone. */
  function change<T extends object>(edit: (tree: Branch[]) => T | undefined): T | undefined {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const lock = join(directory, 'tree.lock');
    mkdirSync(lock, { mode: 0o700 });
    try {
      const tree = read();
      const happened = edit(tree);
      if (!happened) return;
      writeFileSync(file + '.tmp', JSON.stringify(tree, null, 2) + '\n', { mode: 0o600, flush: true });
      renameSync(file + '.tmp', file);
      appendFileSync(join(directory, 'tree-history.jsonl'),
        JSON.stringify({ at: new Date().toISOString(), ...happened }) + '\n', { mode: 0o600, flush: true });
      return happened;
    } finally {
      rmdirSync(lock);
    }
  }

  return { read, change };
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
  const branch: Branch = { id: randomUUID(), parent, want: want.trim(), by, why, readings: [] };
  tree.push(branch);
  return branch;
}

/** The owner changed what they want. The old measurement may not fit, and neither may anything below it. */
export function changeBranch(tree: Branch[], id: string, want: string, why: string): Branch {
  const branch = find(tree, id);
  if (!want.trim()) throw new Error('Say what you want.');
  Object.assign(branch, { want: want.trim(), why, by: 'owner', readings: [], lookAgain: true });
  delete branch.measure;
  delete branch.need;
  for (const below of under(tree, id)) below.lookAgain = true;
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
  branch.readings.push(reading);
  delete branch.need;
  return branch;
}

export const isBetter = (measure: Measure, value: number, than: number) =>
  measure.better === 'higher' ? value > than : value < than;

export function isMet({ measure, readings }: Branch): boolean {
  const value = readings.at(-1)?.value;
  return measure?.goal !== undefined && value !== undefined && !isBetter(measure, measure.goal, value);
}

export function nowFor({ measure, readings, need }: Branch): string {
  const reading = readings.at(-1);
  if (measure && reading) return `${reading.value} ${measure.unit} (${measure.what})`;
  return need ? `Can't measure this yet. Needs: ${need}` : 'Not measured yet';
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
      ...(branch.need ? [`${indent}  next: find a way to measure this`] : []),
      `${indent}  id:   ${branch.id}`,
    ];
    const below = showTree(tree, branch.id, depth + 1);
    return lines.join('\n') + '\n' + (below ? '\n' + below : '');
  }).join('\n');
}
