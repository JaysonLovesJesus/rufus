import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { openStore } from './store.ts';

/** Something Rufus wants to do and needs approval for. */
export interface Ask {
  id: string;
  at: string;
  branch?: string;
  command: string;
  why: string;
  status: 'waiting' | 'approved' | 'denied' | 'running' | 'done';
  /** The AI reset this is for. It can be approved before it's needed. */
  reset?: string;
  /** Use the reset before this time, like when the Mac will be offline. */
  useBy?: string;
}

interface Trust {
  level: 'ask' | 'act';
  /** Rufus loses trust if any of his code changes. */
  code?: string;
  asks: Ask[];
}

/** A fingerprint of all of Rufus's code. */
export function codeDigest(folder = import.meta.dirname): string {
  const hash = createHash('sha256');
  for (const name of readdirSync(folder).filter(name => /\.(ts|js|mjs)$/.test(name) && !name.endsWith('.test.ts')).sort()) {
    hash.update(JSON.stringify([name, readFileSync(join(folder, name), 'utf8')]));
  }
  return hash.digest('hex');
}

/** Looking never needs approval. Trust decides whether Rufus asks before doing anything else. */
export function openTrust(directory: string, code = codeDigest()) {
  const store = openStore<Trust>(directory, 'trust', () => ({ level: 'ask', asks: [] }));
  const move = (id: string, from: Ask['status'], to: Ask['status']) => store.change(({ asks }) => {
    const ask = asks.find(candidate => candidate.id === id && candidate.status === from);
    return ask && { ...Object.assign(ask, { status: to }) };
  });
  return {
    level: (): Trust['level'] => {
      const trust = store.read();
      return trust.level === 'act' && trust.code === code ? 'act' : 'ask';
    },
    set: (level: Trust['level']) => { store.change(trust => Object.assign(trust, { level, code })); },
    asks: () => store.read().asks,
    ask: (command: string, why: string, branch: string | undefined, at: string, reset?: string): Ask => store.change(trust => {
      const ask: Ask = { id: randomUUID().slice(0, 8), at, branch, command, why, status: 'waiting', ...(reset ? { reset } : {}) };
      // Remember each answer about a reset so he doesn't ask again.
      trust.asks = [...trust.asks.filter(({ status, reset }) => reset || (status !== 'done' && status !== 'denied')), ask];
      return ask;
    })!,
    /** The owner can change their answer about a reset until it's used. */
    answer: (id: string, approved: boolean, useBy?: string) => store.change(({ asks }) => {
      const ask = asks.find(candidate => candidate.id === id && (candidate.status === 'waiting'
        || (candidate.reset && (candidate.status === 'approved' || candidate.status === 'denied'))));
      if (!ask) return;
      ask.status = approved ? 'approved' : 'denied';
      if (ask.reset && useBy) ask.useBy = useBy;
      return { ...ask };
    }),
    start: (id: string) => move(id, 'approved', 'running'),
    finish: (id: string) => move(id, 'running', 'done'),
    /** Go back to approved. Only use this if it's safe to try again. */
    retry: (id: string) => move(id, 'running', 'approved'),
    deniedResets: () => store.read().asks.flatMap(({ reset, status }) => reset && status === 'denied' ? [reset] : []),
  };
}
