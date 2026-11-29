import type { V3Event } from '../store';
import type { Sense, SensePollContext } from './types';
import { runCommand, type CommandRunner } from './util';

export interface ActiveApp {
  name: string;
  bundleId?: string;
}

const TIMEOUT_MS = 3000;

/** Parses `lsappinfo info <ASN>` output. */
export function parseLsappinfo(raw: string): ActiveApp | null {
  const name = (/^"LSDisplayName"="([^"]*)"/m.exec(raw) ?? /^"(.+?)" ASN:/m.exec(raw))?.[1];
  const bundleId = /(?:bundleID|"CFBundleIdentifier")="([^"]+)"/.exec(raw)?.[1];
  if (!name) return null;
  return { name, ...(bundleId ? { bundleId } : {}) };
}

/** Resolves null when no app is frontmost (for example a locked screen). */
export async function readFrontApp(
  run: CommandRunner = runCommand,
  signal?: AbortSignal,
): Promise<ActiveApp | null> {
  const opts = { timeoutMs: TIMEOUT_MS, signal };
  const asn = (await run('lsappinfo', ['front'], opts)).stdout.trim();
  if (!asn.startsWith('ASN:')) return null;
  const app = parseLsappinfo((await run('lsappinfo', ['info', asn], opts)).stdout);
  if (!app) throw new Error('Could not parse lsappinfo output');
  return app;
}

export interface ActiveAppSenseOptions {
  fetcher?: (signal: AbortSignal) => Promise<ActiveApp | null>;
  run?: CommandRunner;
  id?: string;
  intervalMs?: number;
}

export class ActiveAppSense implements Sense {
  readonly id: string;
  readonly source = 'active-app';
  readonly intervalMs: number;
  readonly timeoutMs = 10_000;

  private readonly fetcher: (signal: AbortSignal) => Promise<ActiveApp | null>;
  private current?: ActiveApp;

  constructor(opts: ActiveAppSenseOptions = {}) {
    this.id = opts.id ?? 'active-app';
    this.intervalMs = opts.intervalMs ?? 5000;
    this.fetcher = opts.fetcher ?? ((signal) => readFrontApp(opts.run, signal));
  }

  /** The first observation is the baseline; events are emitted only for later switches. */
  async poll(ctx: SensePollContext): Promise<V3Event[]> {
    const app = await this.fetcher(ctx.signal);
    if (!app) return [];
    const previous = this.current;
    if (!previous) {
      this.current = app;
      return [];
    }
    const key = app.bundleId ?? app.name;
    if (key === (previous.bundleId ?? previous.name)) return [];

    ctx.onDelivered(() => {
      this.current = app;
    });
    return [
      {
        id: `app_${ctx.now.getTime()}_${key}`,
        source: this.source,
        subject: `Switched to ${app.name}`,
        body: `Active app changed from ${previous.name} to ${app.name}`,
        at: ctx.now.toISOString(),
        meta: {
          app: app.name,
          previousApp: previous.name,
          ...(app.bundleId ? { bundleId: app.bundleId } : {}),
        },
      },
    ];
  }
}
