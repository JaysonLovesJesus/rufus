import type { V3Event } from '../store';
import type { Sense, SensePollContext } from './types';
import { isMissingCommand, runCommand, toIso, withTimeout, type CommandRunner } from './util';

export interface GmailMessage {
  id: string;
  threadId?: string;
  from?: string;
  subject?: string;
  snippet?: string;
  date?: string;
  labels?: string[];
  unread?: boolean;
}

export interface GmailFetchRequest {
  query: string;
  max: number;
  signal: AbortSignal;
}

export type GmailFetcher = (req: GmailFetchRequest) => Promise<GmailMessage[]>;

export interface GmailCommand {
  command: string;
  /** `{query}` and `{max}` are substituted. */
  args: string[];
}

const DEFAULT_COMMANDS: GmailCommand[] = [
  { command: 'gog', args: ['gmail', 'messages', 'search', '{query}', '--max', '{max}', '--json'] },
  { command: 'gmail', args: ['search', '{query}', '--max', '{max}', '--json'] },
];
const TIMEOUT_MS = 15_000;

function text(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return undefined;
}

/** Accepts a bare array or a `{messages|threads|emails|results: [...]}` envelope. */
export function parseGmailOutput(raw: string): GmailMessage[] {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Gmail CLI did not return JSON');
  }
  const envelope = data as Record<string, unknown> | null;
  const list = Array.isArray(data)
    ? data
    : ['messages', 'threads', 'emails', 'results'].map((k) => envelope?.[k]).find(Array.isArray);
  if (!list) throw new Error('Gmail CLI returned no message list');

  const messages: GmailMessage[] = [];
  for (const item of list as Array<Record<string, unknown> | null>) {
    const id = text(item?.id, item?.messageId, item?.threadId);
    if (!item || !id) continue;
    const labels = item.labels ?? item.labelIds;
    const date = item.date ?? item.internalDate ?? item.timestamp;
    messages.push({
      id,
      threadId: text(item.threadId),
      from: text(item.from, item.sender, item.fromEmail),
      subject: text(item.subject),
      snippet: text(item.snippet, item.body, item.text),
      date: typeof date === 'number' ? String(date) : text(date),
      labels: Array.isArray(labels) ? labels.map(String) : undefined,
      unread: typeof item.unread === 'boolean' ? item.unread : undefined,
    });
  }
  if (list.length > 0 && messages.length === 0) {
    throw new Error('Gmail CLI returned messages without ids');
  }
  return messages;
}

/** Uses the given command, or the first of `gog` / `gmail` found on PATH. */
export function createGmailCliFetcher(
  opts: { command?: GmailCommand; run?: CommandRunner } = {},
): GmailFetcher {
  const run = opts.run ?? runCommand;
  const candidates = opts.command ? [opts.command] : DEFAULT_COMMANDS;

  return async ({ query, max, signal }) => {
    for (const { command, args } of candidates) {
      const filled = args.map((a) => a.replace('{query}', () => query).replace('{max}', String(max)));
      try {
        const { stdout } = await run(command, filled, { timeoutMs: TIMEOUT_MS, signal });
        return parseGmailOutput(stdout);
      } catch (err) {
        if (!isMissingCommand(err)) throw err;
      }
    }
    throw new Error(
      `No Gmail CLI found (tried ${candidates.map((c) => c.command).join(', ')}); pass a fetcher or command`,
    );
  };
}

export interface GmailSenseOptions {
  fetcher?: GmailFetcher;
  command?: GmailCommand;
  run?: CommandRunner;
  query?: string;
  max?: number;
  id?: string;
  intervalMs?: number;
  timeoutMs?: number;
}

export class GmailSense implements Sense {
  readonly id: string;
  readonly source = 'gmail';
  readonly intervalMs: number;

  private readonly fetcher: GmailFetcher;
  private readonly query: string;
  private readonly max: number;
  private readonly fetchTimeoutMs: number;

  constructor(opts: GmailSenseOptions = {}) {
    this.id = opts.id ?? 'gmail';
    this.intervalMs = opts.intervalMs ?? 3 * 60_000;
    this.fetcher = opts.fetcher ?? createGmailCliFetcher(opts);
    this.query = opts.query ?? 'is:unread newer_than:2d';
    this.max = opts.max ?? 25;
    this.fetchTimeoutMs = Math.min(opts.timeoutMs ?? TIMEOUT_MS, TIMEOUT_MS);
  }

  async poll(ctx: SensePollContext): Promise<V3Event[]> {
    const messages = await withTimeout('Gmail fetch', this.fetchTimeoutMs, ctx.signal, (signal) =>
      this.fetcher({ query: this.query, max: this.max, signal }),
    );
    return messages
      .filter((m) => m.unread !== false)
      .map((m) => ({
        id: `gmail_${m.id}`,
        source: this.source,
        ...(m.from ? { from: m.from } : {}),
        subject: m.subject ?? '(no subject)',
        body: m.snippet ?? m.subject ?? '(no preview)',
        at: toIso(m.date) ?? ctx.now.toISOString(),
        meta: {
          gmailId: m.id,
          ...(m.threadId ? { threadId: m.threadId } : {}),
          ...(m.labels ? { labels: m.labels } : {}),
        },
      }));
  }
}
