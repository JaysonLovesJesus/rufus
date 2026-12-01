import type { Observation } from './mind.ts';
import { addBranch, addReading, changeBranch, nowFor, openTree, removeBranch, type Branch } from './tree.ts';

const maxOwnerBranches = 100;

/** Tells AI how to change the tree when the owner asks. The owner's own branches come first. */
export function treeForChat(tree: Branch[]) {
  return {
    instruction: 'If the owner\'s current message clearly changes the tree, return one treeChange. Its "quote" must be copied exactly from that message. '
      + 'Use {"kind": "add", "parent": id or null for a new direction, "want", "quote"} for something they want, not a task. '
      + 'Use {"kind": "change", "id", "want", "quote"} when what they want changed, {"kind": "remove", "id", "quote"} when they no longer want it or say one of your branches is wrong, '
      + 'or {"kind": "reading", "id", "value", "quote"} when they give a number for a branch that has a measure. '
      + 'Leave it out for questions, brainstorming, maybes or anything unclear.',
    branches: [...tree].sort((left, right) => Number(left.by === 'rufus') - Number(right.by === 'rufus'))
      .slice(0, 100).map(branch => ({ id: branch.id, parent: branch.parent, want: branch.want, by: branch.by, now: nowFor(branch), measure: branch.measure?.what })),
  };
}

/** Change the tree only if the owner's own words support it. */
export function applyOwnerChange(directory: string, observation: Observation, value: unknown) {
  if (!observation.ownerChat || observation.forwarded || !observation.detail || !value || typeof value !== 'object') return;
  const { kind, id, parent, want, quote, value: number } = value as Record<string, unknown>;
  if (typeof quote !== 'string' || !quote.trim() || quote.length > 300 || !observation.detail.includes(quote)) return;
  const newWant = typeof want === 'string' && want.trim().length <= 240 ? want : '';
  return openTree(directory).change(tree => {
    // A bad ID or missing words shouldn't stop Rufus from replying.
    try {
      if (kind === 'add' && (parent === null || typeof parent === 'string')) {
        if (tree.filter(branch => branch.by === 'owner').length >= maxOwnerBranches) return;
        return { kind, branch: addBranch(tree, parent, newWant, 'owner', quote) };
      }
      if (typeof id !== 'string') return;
      if (kind === 'change') return { kind, before: structuredClone(tree.find(branch => branch.id === id)), branch: changeBranch(tree, id, newWant, quote) };
      if (kind === 'remove' && quote.trim().length >= 12) return { kind, quote, removed: removeBranch(tree, id) };
      if (kind === 'reading' && typeof number === 'number' && quote.match(/-?\d+(?:\.\d+)?/g)?.some(text => Number(text) === number)) {
        return { kind, quote, branch: addReading(tree, id, { at: new Date().toISOString(), value: number }).id, value: number };
      }
    } catch {
      return;
    }
  });
}
