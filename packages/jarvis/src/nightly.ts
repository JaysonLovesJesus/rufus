import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { briefFor, readGuess, type Decision, type Guess } from './mind.ts';
import type { openState } from './state.ts';

type State = ReturnType<typeof openState>;
type Snapshot = ReturnType<State['read']>;
type Observation = Decision['observation'];
type Answer = Pick<Guess, 'doing' | 'matters' | 'jarvis'>;
type Scope = [gapId: string | null, app: string, title: string, url: string | null, detail: string | null];
type Rule = { scope: Scope; feedbackId: string; feedbackOrder: number; answer: Answer };

const maxRules = 32;
const maxReplay = 128;
const maxSource = 3 * 1024 * 1024;
const fileName = 'nightly-rules.ts';
const header = [
  'type Scope = [string | null, string, string, string | null, string | null];',
  'type Answer = { doing: string; matters: string; jarvis: string };',
  'type Rule = { scope: Scope; feedbackId: string; feedbackOrder: number; answer: Answer };',
  'export const rules: Rule[] = ',
].join('\n');
const footer = ';\n';

function scopeFor(observation: Observation, gapId?: string): Scope {
  return [gapId ?? null, observation.app, observation.title, observation.url ?? null, observation.detail ?? null];
}

function scopeKey(scope: Scope) {
  return JSON.stringify(scope);
}

function answerFor(value: unknown): Answer | undefined {
  try {
    const { doing, matters, jarvis } = readGuess(value);
    const answer = { doing, matters, jarvis };
    if (isDeepStrictEqual(value, answer)) return answer;
  } catch {
    // Feedback outside the supported schema remains input to the normal model.
  }
}

function expectedAnswer(decision: Decision): Answer | undefined {
  if (decision.taught) return answerFor(decision.taught);
  if (!decision.correction) return;
  try {
    return answerFor(JSON.parse(decision.correction));
  } catch {
    // Free-form feedback has no independent expected answer for deterministic replay.
  }
}

function latestFeedback(snapshot: Snapshot) {
  const latest = new Map<string, [string, Decision]>();
  for (const [id, decision] of snapshot.decisions) {
    if (decision.observation.ownerChat || (!decision.taught && !decision.correction)) continue;
    const key = scopeKey(scopeFor(decision.observation, decision.gapId));
    const previous = latest.get(key)?.[1];
    if (!previous || (decision.feedbackOrder ?? 0) > (previous.feedbackOrder ?? 0)) {
      latest.set(key, [id, decision]);
    }
  }
  return latest;
}

function emit(rules: Rule[]) {
  // Escape line separators and controls in the TS source, including raw owner text.
  return header + JSON.stringify(rules, null, 2).replace(/[\u2028\u2029]/g, c =>
    '\\u' + c.charCodeAt(0).toString(16)) + footer;
}

function parse(source: string): Rule[] {
  if (Buffer.byteLength(source) > maxSource || !source.startsWith(header) || !source.endsWith(footer)) {
    throw new Error('Invalid nightly rules source.');
  }
  const raw: unknown = JSON.parse(source.slice(header.length, -footer.length));
  if (!Array.isArray(raw) || raw.length > maxRules) throw new Error('Invalid nightly rules list.');
  const rules: Rule[] = [];
  const scopes = new Set<string>();
  for (const rule of raw) {
    const { scope, feedbackId, feedbackOrder, answer: rawAnswer } = rule ?? {};
    const answer = answerFor(rawAnswer);
    if (!Array.isArray(scope) || scope.length !== 5
      || !scope.every((value, index) => typeof value === 'string' ? value.length <= 2500 : value === null && index !== 1 && index !== 2)
      || typeof feedbackId !== 'string' || !feedbackId || feedbackId.length > 128
      || !Number.isSafeInteger(feedbackOrder) || feedbackOrder < 0 || !answer
      || scopes.has(scopeKey(scope as Scope))) throw new Error('Invalid nightly rule.');
    scopes.add(scopeKey(scope as Scope));
    rules.push({ scope: scope as Scope, feedbackId, feedbackOrder, answer });
  }
  if (source !== emit(rules)) throw new Error('Nightly rules must use the canonical declaration.');
  return rules;
}

function readOptional(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function approvedRules(rules: Rule[], latest: ReturnType<typeof latestFeedback>) {
  const approved = new Map<string, Answer>();
  for (const rule of rules) {
    const key = scopeKey(rule.scope);
    const feedback = latest.get(key);
    if (feedback?.[0] === rule.feedbackId && (feedback[1].feedbackOrder ?? 0) === rule.feedbackOrder
      && isDeepStrictEqual(rule.answer, expectedAnswer(feedback[1]))) {
      approved.set(key, rule.answer);
    }
  }
  return approved;
}

function selectAnswer(rules: Map<string, Answer>, observation: Observation, gapId?: string): Answer | undefined {
  if (!observation.ownerChat) return rules.get(scopeKey(scopeFor(observation, gapId)));
}

/** Call with the same snapshot and gap ID used to build the live decision brief. */
export function readNightlyGuess(directory: string, snapshot: Snapshot, observation: Observation, gapId?: string): Answer | undefined {
  if (observation.ownerChat) return;
  try {
    const source = readOptional(join(directory, fileName));
    if (!source) return;
    const key = scopeKey(scopeFor(observation, gapId));
    const matching = parse(source).filter(rule => scopeKey(rule.scope) === key);
    if (matching.length) return selectAnswer(approvedRules(matching, latestFeedback(snapshot)), observation, gapId);
  } catch {
    // Missing, unreadable, or invalid rules fall back to the existing decision path.
  }
}

function replace(path: string, contents: string) {
  const temporary = path + '.' + randomUUID();
  try {
    writeFileSync(temporary, contents, { flag: 'wx', mode: 0o600, flush: true });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function rewrite(directory: string, snapshot: Snapshot) {
  const path = join(directory, fileName);
  const source = readOptional(path);
  const current = source === undefined ? [] : parse(source);
  const latest = latestFeedback(snapshot);
  const baseline = approvedRules(current, latest);
  const retained = current.filter(rule => baseline.has(scopeKey(rule.scope)));
  const retainedScopes = new Set(retained.map(rule => scopeKey(rule.scope)));
  const candidates = [...latest].sort(([, [, a]], [, [, b]]) => (b.feedbackOrder ?? 0) - (a.feedbackOrder ?? 0));
  const additions: Rule[] = [];
  const expected = new Map<string, Answer>();
  const history = [...snapshot.decisions.values()];
  // Gap assignment can change since recording. Replay against the current tree.
  for (const [key, [id, decision]] of candidates) {
    if (retained.length + additions.length >= maxRules) break;
    const scope = scopeFor(decision.observation, decision.gapId);
    const answer = expectedAnswer(decision);
    if (!answer || retainedScopes.has(key) || id.length > 128
      || scope.some(value => value !== null && value.length > 2500)
      || briefFor(decision.observation, snapshot.tree, []).gapId !== decision.gapId) continue;
    additions.push({ scope, feedbackId: id, feedbackOrder: decision.feedbackOrder ?? 0, answer });
    expected.set(key, answer);
  }
  if (!additions.length && retained.length === current.length) return { promoted: 0, replayed: 0 };

  const proposedSource = emit([...retained, ...additions]);
  const parsed = parse(proposedSource);
  const candidate = approvedRules(parsed, latest);
  const witnesses = new Set([
    ...history.slice(-maxReplay),
    ...parsed.map(rule => snapshot.decisions.get(rule.feedbackId)!),
  ]);
  const witnessed = new Set<string>();
  for (const decision of witnesses) {
    const { observation } = decision;
    const { gapId } = briefFor(observation, snapshot.tree, []);
    const key = scopeKey(scopeFor(observation, gapId));
    const before = selectAnswer(baseline, observation, gapId);
    const after = selectAnswer(candidate, observation, gapId);
    const target = observation.ownerChat ? undefined : expected.get(key);
    if (!isDeepStrictEqual(after, target ?? before)) throw new Error('Nightly rule failed recorded replay.');
    if (target) witnessed.add(key);
  }
  if (witnessed.size !== additions.length) throw new Error('Nightly rule lacks a recorded replay witness.');
  replace(path, proposedSource);
  return { promoted: additions.length, replayed: witnesses.size };
}

/** Run once after the configured local hour per civil date. Call from the service's existing tick. */
export function nightlyTick(directory: string, state: State, now = new Date(), hour = 2) {
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isFinite(now.getTime())) {
    throw new RangeError('Supply a valid date and local hour from 0 through 23.');
  }
  if (now.getHours() < hour) return;
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((part, index) => String(part).padStart(index === 0 ? 4 : 2, '0')).join('-');
  const stamp = join(directory, 'nightly-date');
  if ((readOptional(stamp) ?? '') >= day) return;
  let result: ReturnType<typeof rewrite> | undefined;
  // Reuse the journal's lock so owner feedback cannot change between replay and publication.
  state.update(snapshot => {
    if ((readOptional(stamp) ?? '') >= day) return;
    result = rewrite(directory, snapshot);
    replace(stamp, day);
    return undefined;
  });
  return result;
}
