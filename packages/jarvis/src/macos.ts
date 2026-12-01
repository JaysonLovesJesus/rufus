import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Observation } from './mind.ts';
import type { Look } from './time.ts';

const run = promisify(execFile);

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

async function lookAtMac(signal: AbortSignal): Promise<unknown> {
  if (process.platform !== 'darwin') throw new Error('Live observation requires macOS. Use replay elsewhere.');
  const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', join(import.meta.dirname, 'look.js')], {
    signal, timeout: 5000,
  });
  return JSON.parse(stdout);
}

export async function observeMac(signal: AbortSignal): Promise<Observation> {
  return parseObservation(await lookAtMac(signal));
}

/** Keep only what's needed to track time. */
export function parseLook(value: unknown): Look {
  const { app, url } = parseObservation(value);
  const site = url && new URL(url).hostname.replace(/^www\./, '');
  return { app, ...(site ? { site } : {}), away: (value as { away?: unknown }).away !== false };
}

export async function lookForTime(signal: AbortSignal): Promise<Look> {
  return parseLook(await lookAtMac(signal));
}

export async function captureMac(signal: AbortSignal): Promise<NonNullable<Observation['screenshot']>> {
  const directory = await mkdtemp(join(tmpdir(), 'rufus-capture-'));
  const image = join(directory, 'screen.jpg');
  try {
    await run('/usr/sbin/screencapture', ['-x', '-m', '-t', 'jpg', image], { signal, timeout: 10_000 });
    await run('/usr/bin/sips', ['-Z', '1440', image], { signal, timeout: 10_000 });
    const data = await readFile(image, { signal });
    if (!data.length || data.length > 4_000_000) throw new Error('Screenshot is empty or too large.');
    return { mediaType: 'image/jpeg', base64: data.toString('base64') };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
