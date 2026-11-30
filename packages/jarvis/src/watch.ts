import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { type Guess, type Observation } from './mind.ts';
import { dispatchDecision, thinkOnce } from './loop.ts';
import type { ActionStatus } from './state.ts';
import { openState } from './state.ts';

export interface WatchOptions {
  directory: string;
  observe: (signal: AbortSignal) => Promise<Observation | null>;
  think: (brief: unknown, signal: AbortSignal) => Promise<unknown>;
  capture?: (signal: AbortSignal) => Promise<NonNullable<Observation['screenshot']>>;
  onGuess: (id: string, guess: Guess, status?: ActionStatus) => void;
  onError?: (error: unknown) => void;
  settleMs?: number;
  intervalMs?: number;
  rateLimit?: boolean;
  execute?: Parameters<typeof dispatchDecision>[0]['execute'];
  signal?: AbortSignal;
  minutes?: number;
  continuous?: boolean;
}

export async function watch(options: WatchOptions) {
  const duration = options.minutes ?? 60;
  if (options.continuous && options.minutes !== undefined) throw new Error('Choose a duration or continuous watch.');
  if (!Number.isFinite(duration) || duration <= 0 || duration > 60) {
    throw new Error('Watch duration must be greater than zero and at most 60 minutes.');
  }
  const stop = AbortSignal.any([
    ...(options.continuous ? [] : [AbortSignal.timeout(Math.round(duration * 60_000))]),
    ...(options.signal ? [options.signal] : []),
  ]);
  const state = openState(options.directory);
  const stopFile = join(options.directory, 'STOP');
  const manual = new AbortController();
  const checkStop = () => { if (existsSync(stopFile)) manual.abort(); };
  checkStop();
  const timer = setInterval(checkStop, 250);
  const signal = AbortSignal.any([stop, manual.signal]);
  let current = '';
  let handled = '';
  let since = 0;
  let asked = 0;
  try {
    while (!signal.aborted) {
      const observation = await options.observe(signal);
      const key = observation ? JSON.stringify([observation.app, observation.title, observation.url, observation.detail, observation.sourceEventId]) : '';
      if (key !== current) {
        current = key;
        since = performance.now();
        handled = '';
      }
      if (observation && current !== handled && performance.now() - since >= (observation.ownerChat ? 0 : options.settleMs ?? 10_000)) {
        const request = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
        try {
          const capture = observation.app.startsWith('Source: ') ? undefined : options.capture;
          const result = await thinkOnce({ state, observation, think: options.think, signal: request, capture, rateLimit: options.rateLimit });
          if (result) {
            asked += Number(result.modelCalled);
            handled = current;
            const action = await dispatchDecision({ state, id: result.id, signal: request, execute: options.execute });
            options.onGuess(result.id, result.guess, action);
          }
        } catch (error) {
          if (signal.aborted) break;
          if (!options.onError) throw error;
          options.onError(error);
        }
      }
      await delay(options.intervalMs ?? 2000, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  } finally {
    clearInterval(timer);
  }
  return asked;
}
