import { readNightlyGuess } from './nightly.ts';
import { inspectSelf } from './self.ts';
import { applyGapUpdate, explicitGoal, gapBrief } from './gap-updates.ts';
import { randomUUID } from 'node:crypto';
import { actionCommand, handsDigest, performAction, readCapability, type Capability } from './hands.ts';
import { briefFor, readGuess, type Decision, type Guess, type Observation } from './mind.ts';
import { openState, type ActionStatus, type Event } from './state.ts';
import { resolveTrust, type TrustGrants } from './trust.ts';

const hour = 3_600_000;
type State = ReturnType<typeof openState>;
type Think = (brief: unknown, signal: AbortSignal) => Promise<unknown>;

function sameSituation(left: Observation, right: Observation) {
  return left.app === right.app && left.title === right.title && left.url === right.url
    && left.detail === right.detail;
}

export function correct(state: State, id: string, text: string, taught?: Guess) {
  state.update(snapshot => {
    if (!snapshot.decisions.has(id) || !text.trim() || text.length > 3000) {
      throw new Error('Supply a saved decision ID and a correction of at most 3000 characters.');
    }
    const event: Event = taught
      ? { kind: 'taught', id, guess: { doing: taught.doing, matters: taught.matters, jarvis: taught.jarvis } }
      : { kind: 'correction', id, text };
    return { event, value: id };
  });
}

export async function thinkOnce(input: {
  state: State; observation: Observation; think: Think; signal: AbortSignal;
  capture?: (signal: AbortSignal) => Promise<NonNullable<Observation['screenshot']>>;
  rateLimit?: boolean;
}) {
  const { state, observation, signal } = input;
  const { screenshot: _image, ...saved } = observation;
  const snapshot = state.read();
  const initial = briefFor(saved, snapshot.tree, [...snapshot.decisions.values()]);
  const latestFeedback = [...snapshot.decisions].filter(([, decision]) =>
    (decision.taught || decision.correction) && decision.gapId === initial.gapId
    && sameSituation(decision.observation, saved))
    .sort(([, a], [, b]) => (b.feedbackOrder ?? 0) - (a.feedbackOrder ?? 0))[0];
  const learned = !saved.ownerChat && latestFeedback?.[1].taught ? latestFeedback : undefined;
  const nightly = readNightlyGuess(state.directory, snapshot, saved, initial.gapId);
  let guess: Guess;
  if (nightly) {
    guess = nightly;
  } else if (learned?.[1].taught) {
    guess = learned[1].taught;
  } else {
    if (input.rateLimit !== false) {
      const reserved = state.update(current => {
        const at = Date.now();
        if (saved.ownerChat) {
          if (current.chatAttempts.filter(previous => at - previous < hour).length >= 30
            || current.chatAttempts.some(previous => at - previous < 5000)) return;
        } else if (current.attempts.some(previous => at - previous < hour / 20)) return;
        return { event: { kind: 'attempt', at, channel: saved.ownerChat ? 'telegram' : undefined }, value: true };
      });
      if (!reserved) return;
    }
    const screenshot = await input.capture?.(signal);
    const self = saved.ownerChat ? inspectSelf(saved.detail ?? '') : undefined;
    const brief = {
      ...initial.brief,
      observation: screenshot ? { ...saved, screenshot } : saved,
      self: self?.length ? { instruction: 'Answer questions about your implementation from these exact excerpts. Cite file names, and say when code does not establish an answer. Never claim the ability to run these files yourself.', files: self } : undefined,
      sharedLocation: saved.ownerChat && /\b(location|where am I|coordinates|GPS)\b/i.test(saved.detail ?? '')
        ? [...snapshot.sources.values()].flatMap(source => [source.observation, ...(source.inbox ?? [])])
          .filter(item => item?.location && item.observedAt)
          .sort((a, b) => b!.observedAt!.localeCompare(a!.observedAt!))
          .slice(0, 1)
          .map(item => ({ reading: item?.detail, observedAt: item?.observedAt }))
        : undefined,
      gapMaintenance: saved.ownerChat ? gapBrief(snapshot.tree) : undefined,
    };
    signal.throwIfAborted();
    const response = await input.think(brief, signal);
    signal.throwIfAborted();
    guess = readGuess(response);
    if (saved.forwarded) delete guess.action;
    applyGapUpdate(state, saved, (response as { gapUpdate?: unknown }).gapUpdate)
      ?? applyGapUpdate(state, saved, explicitGoal(saved));
    if (saved.ownerChat && !guess.reply) guess.reply = 'I couldn’t produce a reply to that. Please try again.';
  }
  signal.throwIfAborted();
  const id = randomUUID();
  const decision: Decision = {
    at: new Date().toISOString(), observation: saved, gapId: initial.gapId,
    guess, learnedFrom: learned?.[0],
  };
  state.update(() => ({ event: { kind: 'decision', id, decision }, value: id }));
  return { id, guess, modelCalled: !learned && !nightly };
}

export async function dispatchDecision(options: {
  state: State; id: string; signal: AbortSignal; approve?: boolean; dismiss?: boolean;
  execute?: Parameters<typeof performAction>[1];
  digest?: string;
}): Promise<ActionStatus | undefined> {
  const { state, id, approve, dismiss, signal } = options;
  const digest = options.digest ?? handsDigest();
  const prepared = state.update<{ status: ActionStatus; capability?: Capability; argument: string; grants: TrustGrants }>(snapshot => {
    const request = snapshot.decisions.get(id)?.guess.action;
    if (!request) {
      if (approve || dismiss) throw new Error('Decision has no action.');
      return;
    }
    const previous = snapshot.actions.get(id);
    if (previous && previous.status !== 'pending') return;
    if ((approve || dismiss) && (!previous || previous.digest !== digest)) {
      throw new Error('Action is not pending under the current behavior.');
    }
    let capability: Capability;
    try {
      capability = readCapability(request.capability);
      actionCommand(capability, request.argument);
    } catch {
      return { event: { kind: 'action', id, digest, at: new Date().toISOString(), status: 'failed' },
        value: { status: 'failed' as const, capability: undefined, argument: request.argument, grants: snapshot.grants } };
    }
    const level = resolveTrust(snapshot.grants, capability, digest);
    const status: ActionStatus = dismiss ? 'dismissed'
      : level === 'suggest' ? 'suggested'
      : level === 'ask' && !approve ? 'pending' : 'running';
    if (previous?.status === 'pending' && !approve && !dismiss) return;
    const event: Event = { kind: 'action', id, digest, at: new Date().toISOString(), status };
    return { event, value: { status, capability, argument: request.argument, grants: snapshot.grants } };
  });
  if (prepared?.status !== 'running' || !prepared.capability) return prepared?.status;

  // Claim before dispatch. If the process dies after an effect, the claim prevents replay.
  let status: ActionStatus;
  try {
    const result = await performAction({ ...prepared, capability: prepared.capability, digest, approved: !!approve, signal }, options.execute);
    status = result === 'performed' ? 'performed' : 'failed';
  } catch {
    status = 'failed';
  }
  state.update(() => ({
    event: { kind: 'action', id, digest, at: new Date().toISOString(), status }, value: status,
  }));
  return status;
}
