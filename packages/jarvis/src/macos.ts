import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Observation } from './observation.ts';

const run = promisify(execFile);

/** What's in front on the Mac. */
export interface Screen {
  app: string;
  title: string;
  url?: string;
  /** The screen is locked or off. */
  away: boolean;
}

export function parseObservation(value: unknown): Observation {
  const record = value as Partial<Observation> | null;
  if (!record || typeof record.app !== 'string' || !record.app.trim()
      || typeof record.title !== 'string' || (record.url !== undefined && typeof record.url !== 'string')) {
    throw new Error('Observation requires an app, a title, and optionally a URL.');
  }
  let url: string | undefined;
  try {
    const parsed = new URL(record.url ?? '');
    if (['https:', 'http:'].includes(parsed.protocol)) url = parsed.origin + parsed.pathname;
  } catch {
    // Internal and unavailable URLs contribute no context.
  }
  return { app: record.app.slice(0, 200), title: record.title.slice(0, 500), url };
}

/** If it isn't clear whether the screen is on, don't count it. */
export function parseScreen(value: unknown): Screen {
  const { app, title, url } = parseObservation(value);
  return { app, title, ...(url ? { url } : {}), away: (value as { away?: unknown }).away !== false };
}

export async function lookAtScreen(signal: AbortSignal): Promise<Screen> {
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', join(import.meta.dirname, 'look.js')], { signal, timeout: 5000 });
  return parseScreen(JSON.parse(stdout));
}
