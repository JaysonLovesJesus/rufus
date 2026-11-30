import type { InvestigationJob } from './task-worker.ts';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TrustGrant } from './trust.ts';
import { addGap, resolveGap, rootGap, type Decision, type Guess } from './mind.ts';

export type ActionStatus = 'suggested' | 'pending' | 'running' | 'performed' | 'failed' | 'dismissed';
export type Event =
  | { kind: 'job'; job: InvestigationJob }
  | { kind: 'trust'; capability: string; grant?: TrustGrant }
  | { kind: 'action'; id: string; status: ActionStatus; digest: string; at: string }
  | { kind: 'source'; id: string; cursor: unknown; observation?: import('./mind.ts').Observation; inbox?: import('./mind.ts').Observation[] }
  | { kind: 'taught'; id: string; guess: Guess }
  | { kind: 'telegram-reply'; id: string; messageId?: number }
  | { kind: 'attempt'; at: number; channel?: 'telegram' }
  | { kind: 'decision'; id: string; decision: Decision }
  | { kind: 'correction'; id: string; text: string }
  | { kind: 'gap-added'; gap: ReturnType<typeof addGap> }
  | { kind: 'gap-resolved'; id: string; status: 'closed' | 'pruned'; evidence: string };

export function openState(directory: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'history.jsonl');
  const sourceFile = join(directory, 'sources.json');

  function read() {
    let data: string;
    try {
      data = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      data = '';
    }
    const tree = [structuredClone(rootGap)];
    const jobs = new Map<string, InvestigationJob>();
    const decisions = new Map<string, Decision>();
    const attempts: number[] = [];
    const chatAttempts: number[] = [];
    const telegramReplies = new Set<string>();
    const telegramDeliveries = new Map<string, number>();
    const grants = new Map<string, TrustGrant>();
    const actions = new Map<string, Extract<Event, { kind: 'action' }>>();
    const sources = new Map<string, Extract<Event, { kind: 'source' }>>();
    for (const [order, line] of data.split('\n').filter(Boolean).entries()) {
      const event = JSON.parse(line) as Event;
      switch (event.kind) {
        case 'job':
          jobs.set(event.job.id, event.job);
          break;
        case 'trust':
          if (event.grant) grants.set(event.capability, event.grant);
          else grants.delete(event.capability);
          break;
        case 'action':
          actions.set(event.id, event);
          break;
        case 'source':
          sources.set(event.id, event);
          break;
        case 'taught': {
          const decision = decisions.get(event.id);
          if (decision) {
            decision.taught = event.guess;
            decision.feedbackOrder = order;
          }
          break;
        }
        case 'telegram-reply':
          telegramReplies.add(event.id);
          if (event.messageId !== undefined) telegramDeliveries.set(event.id, event.messageId);
          break;
        case 'attempt':
          (event.channel === 'telegram' ? chatAttempts : attempts).push(event.at);
          break;
        case 'decision':
          decisions.set(event.id, event.decision);
          break;
        case 'correction': {
          const decision = decisions.get(event.id);
          if (decision) {
            decision.correction = event.text;
            decision.taught = undefined;
            decision.feedbackOrder = order;
          }
          break;
        }
        case 'gap-added':
          tree.push(event.gap);
          break;
        case 'gap-resolved':
          resolveGap(tree, event.id, event.status, event.evidence);
          break;
      }
    }
    try {
      const latest = JSON.parse(readFileSync(sourceFile, 'utf8')) as Array<Extract<Event, { kind: 'source' }>>;
      for (const source of latest) sources.set(source.id, source);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return { tree, jobs, decisions, attempts, chatAttempts, grants, actions, sources, telegramReplies, telegramDeliveries };
  }

  function append(event: Event) {
    appendFileSync(file, JSON.stringify(event) + '\n', { mode: 0o600, flush: true });
  }
  function update<T>(change: (state: ReturnType<typeof read>) => { event: Event; value: T } | undefined) {
    const lock = join(directory, 'write.lock');
    mkdirSync(lock, { mode: 0o700 });
    try {
      const snapshot = read();
      const next = change(snapshot);
      if (!next) return;
      if (next.event.kind === 'source') {
        snapshot.sources.set(next.event.id, next.event);
        const temporary = sourceFile + '.tmp';
        writeFileSync(temporary, JSON.stringify([...snapshot.sources.values()]) + '\n', { mode: 0o600, flush: true });
        renameSync(temporary, sourceFile);
      } else {
        append(next.event);
      }
      return next.value;
    } finally {
      rmdirSync(lock);
    }
  }
  return { directory, read, update };
}
