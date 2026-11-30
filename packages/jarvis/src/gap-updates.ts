import { addGap, resolveGap, type Gap, type Observation } from './mind.ts';
import { openState } from './state.ts';

export type GapUpdate =
  | { kind: 'add'; parent: string; want: string; now: string; evidence: string }
  | { kind: 'close' | 'prune'; id: string; evidence: string };

export function gapBrief(tree: Gap[]) {
  return {
    instruction: 'Only when this current message states an actionable outstanding owner goal, confirms completion, or cancels a goal, optionally return gapUpdate. Use an exact supporting quote from the current owner message as evidence. Add requires kind "add", parent (root if unsure), want, now, evidence. Resolve requires kind "close" or "prune", an existing id, and evidence. Omit on questions, brainstorming, ambiguities, or hypothetical statements.',
    open: tree.filter(gap => gap.status === 'open').slice(-30).map(({ id, parent, want, now }) => ({ id, parent, want, now })),
  };
}

export function applyGapUpdate(state: ReturnType<typeof openState>, observation: Observation, update: unknown) {
  if (!observation.ownerChat || observation.forwarded || !observation.detail || !update || typeof update !== 'object') return;
  const request = update as Partial<GapUpdate>;
  const evidence = request.evidence;
  if (typeof evidence !== 'string' || evidence.trim().length < 12 || evidence.length > 300
    || !observation.detail.includes(evidence)) return;
  try {
    return state.update(snapshot => {
      if (request.kind === 'add') {
        const { parent, want, now } = request;
        if (typeof parent !== 'string' || typeof want !== 'string' || typeof now !== 'string'
          || want.length > 240 || now.length > 240 || snapshot.tree.filter(gap => gap.status === 'open').length >= 100
          || snapshot.tree.some(gap => gap.want.trim().toLowerCase() === want.trim().toLowerCase())) return;
        const gap = addGap(snapshot.tree, parent, want, now, evidence);
        return { event: { kind: 'gap-added', gap }, value: gap.id };
      }
      if ((request.kind !== 'close' && request.kind !== 'prune') || typeof request.id !== 'string') return;
      const status = request.kind === 'close' ? 'closed' : 'pruned';
      if (snapshot.tree.some(gap => gap.parent === request.id && gap.status === 'open')) return;
      resolveGap(snapshot.tree, request.id, status, evidence);
      return { event: { kind: 'gap-resolved', id: request.id, status, evidence }, value: request.id };
    });
  } catch {
    return;
  }
}

/** The owner sometimes states a goal directly. Capture this even if a model omits its optional decision. */
export function explicitGoal(observation: Observation): GapUpdate | undefined {
  if (!observation.ownerChat || observation.forwarded || !observation.detail) return;
  const match = /^(?:I need to|I must|Please track that I need to) ([^.?!\n]{5,180})(?:[.!]|$)/i.exec(observation.detail.trim());
  if (!match || /\b(if|whether|might|wonder)\b/i.test(match[1])) return;
  const want = match[1].trim();
  const remainder = observation.detail.trim().slice(match[0].length).trim();
  const current = /^(?:It |The .{1,60} )currently .{1,180}(?:[.!]|$)/i.exec(remainder);
  return { kind: 'add', parent: 'root', want, now: current?.[0] ?? 'The owner says this still needs to be done', evidence: match[0] };
}
