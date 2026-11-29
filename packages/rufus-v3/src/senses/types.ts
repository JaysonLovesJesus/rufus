import * as fs from 'node:fs';
import * as path from 'node:path';
import type { V3Event } from '../store';
import { errorMessage, readJsonFile, withTimeout, writeJsonAtomic } from './util';

export interface SensePollContext {
  now: Date;
  /** Aborted on timeout or SenseManager.stop(). */
  signal: AbortSignal;
  lastSuccessAt: string | null;
  /** True for on-demand polls: don't long-poll. */
  immediate: boolean;
  /** Report a partial failure: the poll still succeeds but health shows `degraded`. */
  warn(message: string): void;
  /**
   * Run `commit` only after every event from this poll has been delivered. Senses with a
   * cursor (offset, last-seen app) advance it here so failed deliveries are fetched again.
   */
  onDelivered(commit: () => void | Promise<void>): void;
}

export interface Sense {
  readonly id: string;
  readonly source: string;
  readonly intervalMs: number;
  /** Overrides the manager's per-poll deadline. */
  readonly timeoutMs?: number;
  /** Overrides the manager's backoff ceiling. */
  readonly maxBackoffMs?: number;
  poll(ctx: SensePollContext): Promise<V3Event[]>;
}

export type SenseStatus = 'ok' | 'degraded' | 'broken' | 'quiet';

export interface SenseHealth {
  id: string;
  source: string;
  status: SenseStatus;
  consecutiveFailures: number;
  events24h: number;
  failures24h: number;
  lastPollAt: string | null;
  lastSuccessAt: string | null;
  lastError?: string;
}

/** Throw from a poll to ask for a minimum wait before the next attempt (e.g. HTTP 429). */
export class SenseError extends Error {
  override readonly name = 'SenseError';
  readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

export type SenseEventHandler = (ev: V3Event) => unknown | Promise<unknown>;

export interface SenseManagerOptions {
  /**
   * Receives each new event once. A sense does not poll again until this resolves.
   * Delivery is at-least-once: if it throws, the event is offered again on a later poll,
   * so side effects behind it should be idempotent per `ev.id`.
   * May be omitted if a handler is passed to `start()` instead.
   */
  onEvent?: SenseEventHandler;
  /** Directory for senses.json, seen ids and dropped events. Omit to keep state in memory. */
  stateDir?: string;
  /** Delay between the first polls of successive senses. */
  staggerMs?: number;
  /** No sense is ever scheduled sooner than this. */
  minDelayMs?: number;
  maxBackoffMs?: number;
  brokenAfter?: number;
  quietAfterMs?: number;
  pollTimeoutMs?: number;
  maxDeliveryAttempts?: number;
  seenLimit?: number;
  now?: () => number;
}

const HOUR_MS = 60 * 60 * 1000;

/** Counts per epoch hour: a bounded rolling 24h window. */
type Buckets = Record<string, number>;

interface History {
  firstSuccessAt: string | null;
  events: Buckets;
  failures: Buckets;
}

interface HealthSnapshot {
  updatedAt: string;
  senses: SenseHealth[];
  history: Record<string, History>;
}

interface Entry extends History {
  sense: Sense;
  consecutiveFailures: number;
  lastPollAt: string | null;
  lastSuccessAt: string | null;
  lastError?: string;
  retryAfterMs?: number;
  timer?: ReturnType<typeof setTimeout>;
  controller?: AbortController;
  inFlight?: Promise<void>;
}

/** Also satisfies the daemon's `{ name, start(emit), stop() }` sense contract. */
export class SenseManager {
  readonly name = 'senses';

  private readonly entries = new Map<string, Entry>();
  private readonly seen: Set<string>;
  private readonly delivering = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private readonly restored?: HealthSnapshot;
  private readonly healthPath?: string;
  private readonly seenPath?: string;
  private readonly droppedPath?: string;
  private onEvent?: SenseEventHandler;
  private readonly staggerMs: number;
  private readonly minDelayMs: number;
  private readonly maxBackoffMs: number;
  private readonly brokenAfter: number;
  private readonly quietAfterMs: number;
  private readonly pollTimeoutMs: number;
  private readonly maxDeliveryAttempts: number;
  private readonly seenLimit: number;
  private readonly now: () => number;
  private running = false;

  constructor(opts: SenseManagerOptions) {
    this.onEvent = opts.onEvent;
    this.staggerMs = opts.staggerMs ?? 750;
    this.minDelayMs = opts.minDelayMs ?? 1000;
    this.maxBackoffMs = opts.maxBackoffMs ?? 15 * 60_000;
    this.brokenAfter = opts.brokenAfter ?? 3;
    this.quietAfterMs = opts.quietAfterMs ?? 24 * HOUR_MS;
    this.pollTimeoutMs = opts.pollTimeoutMs ?? 60_000;
    this.maxDeliveryAttempts = opts.maxDeliveryAttempts ?? 3;
    this.seenLimit = opts.seenLimit ?? 5000;
    this.now = opts.now ?? Date.now;

    if (opts.stateDir) {
      const dir = path.resolve(opts.stateDir);
      this.healthPath = path.join(dir, 'senses.json');
      this.seenPath = path.join(dir, 'senses-seen.json');
      this.droppedPath = path.join(dir, 'senses-dropped.jsonl');
      this.restored = readJsonFile<HealthSnapshot>(this.healthPath);
    }
    const seen = this.seenPath ? readJsonFile<unknown>(this.seenPath) : undefined;
    this.seen = new Set(Array.isArray(seen) ? seen.filter((id) => typeof id === 'string') : []);
  }

  register(sense: Sense): this {
    if (this.entries.has(sense.id)) {
      throw new Error(`Sense "${sense.id}" is already registered`);
    }
    const prior = this.restored?.senses?.find((s) => s.id === sense.id);
    const history = this.restored?.history?.[sense.id];
    const entry: Entry = {
      sense,
      consecutiveFailures: prior?.consecutiveFailures ?? 0,
      lastPollAt: prior?.lastPollAt ?? null,
      lastSuccessAt: prior?.lastSuccessAt ?? null,
      lastError: prior?.lastError,
      firstSuccessAt: history?.firstSuccessAt ?? null,
      events: { ...history?.events },
      failures: { ...history?.failures },
    };
    this.entries.set(sense.id, entry);
    if (this.running) this.schedule(entry, 0);
    return this;
  }

  /** `onEvent`, when given, replaces the constructor's handler. */
  start(onEvent?: SenseEventHandler): void {
    if (this.running) return;
    this.onEvent = onEvent ?? this.onEvent;
    this.requireHandler();
    this.running = true;
    let index = 0;
    for (const entry of this.entries.values()) {
      if (!entry.inFlight) this.schedule(entry, index++ * this.staggerMs);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    const inFlight: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      clearTimeout(entry.timer);
      entry.controller?.abort(new Error('SenseManager stopped'));
      if (entry.inFlight) inFlight.push(entry.inFlight);
    }
    await Promise.all(inFlight);
    this.persistHealth();
  }

  /** Polls every sense right away (joining any poll already running) and returns health. */
  async pollAllNow(): Promise<SenseHealth[]> {
    this.requireHandler();
    await Promise.all([...this.entries.values()].map((entry) => this.runPoll(entry, true)));
    return this.health();
  }

  health(): SenseHealth[] {
    return [...this.entries.values()].map((entry) => this.healthOf(entry));
  }

  /** The wait before a sense's next scheduled poll: its interval, doubled per failure. */
  nextDelayMs(id: string): number {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Unknown sense "${id}"`);
    return this.delayFor(entry);
  }

  private requireHandler(): void {
    if (!this.onEvent) throw new Error('SenseManager needs an onEvent handler');
  }

  private delayFor(entry: Entry): number {
    const { intervalMs, maxBackoffMs = this.maxBackoffMs } = entry.sense;
    let delay = intervalMs;
    if (entry.consecutiveFailures > 0) {
      const backoff = intervalMs * 2 ** Math.min(entry.consecutiveFailures, 30);
      delay = Math.min(backoff, Math.max(maxBackoffMs, intervalMs));
    }
    return Math.max(delay, entry.retryAfterMs ?? 0, this.minDelayMs);
  }

  private schedule(entry: Entry, delayMs: number): void {
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => void this.runPoll(entry, false), delayMs);
  }

  private runPoll(entry: Entry, immediate: boolean): Promise<void> {
    if (entry.inFlight) return entry.inFlight;
    clearTimeout(entry.timer);
    const controller = new AbortController();
    entry.controller = controller;
    entry.inFlight = this.executePoll(entry, controller.signal, immediate).finally(() => {
      entry.inFlight = undefined;
      entry.controller = undefined;
      if (this.running) this.schedule(entry, this.delayFor(entry));
    });
    return entry.inFlight;
  }

  /** Never rejects. A poll cut short by stop() leaves health and cursors untouched. */
  private async executePoll(entry: Entry, stop: AbortSignal, immediate: boolean): Promise<void> {
    const { sense } = entry;
    const commits: Array<() => void | Promise<void>> = [];
    const warnings: string[] = [];

    try {
      const events = await withTimeout(
        `${sense.id} poll`,
        sense.timeoutMs ?? this.pollTimeoutMs,
        stop,
        async (signal) =>
          sense.poll({
            now: new Date(this.now()),
            signal,
            lastSuccessAt: entry.lastSuccessAt,
            immediate,
            warn: (message) => warnings.push(message),
            onDelivered: (commit) => commits.push(commit),
          }),
      );
      const delivery = await this.deliver(entry, events, stop, warnings);
      if (stop.aborted) return;
      if (delivery.error) throw new Error(`delivery failed: ${delivery.error}`);
      if (!delivery.held) {
        for (const commit of commits) await commit();
      }

      const at = new Date(this.now()).toISOString();
      entry.lastPollAt = at;
      entry.lastSuccessAt = at;
      entry.firstSuccessAt ??= at;
      entry.consecutiveFailures = 0;
      entry.retryAfterMs = undefined;
      entry.lastError = warnings.length > 0 ? warnings.join('; ') : undefined;
    } catch (err) {
      if (stop.aborted) return;
      entry.lastPollAt = new Date(this.now()).toISOString();
      entry.consecutiveFailures++;
      entry.retryAfterMs = err instanceof SenseError ? err.retryAfterMs : undefined;
      entry.lastError = errorMessage(err);
      this.count(entry.failures);
    }
    this.persistHealth();
  }

  private async deliver(
    entry: Entry,
    events: V3Event[],
    stop: AbortSignal,
    warnings: string[],
  ): Promise<{ error?: string; held: boolean }> {
    const batch = new Set<string>();
    let error: string | undefined;
    let held = false;

    for (const event of events) {
      if (stop.aborted) break;
      const id = event?.id;
      if (typeof id !== 'string' || !id) {
        warnings.push('skipped an event without an id');
        continue;
      }
      if (batch.has(id)) continue;
      batch.add(id);

      if (this.seen.has(id)) {
        // Refresh so ids a source keeps returning are not the ones evicted.
        this.seen.delete(id);
        this.seen.add(id);
        continue;
      }
      if (this.delivering.has(id)) {
        held = true;
        continue;
      }

      this.delivering.add(id);
      try {
        await this.onEvent!(event);
        this.attempts.delete(id);
        this.markSeen(id);
        this.count(entry.events);
      } catch (err) {
        if (stop.aborted) break; // shutting down: not the event's fault
        const attempt = (this.attempts.get(id) ?? 0) + 1;
        if (attempt < this.maxDeliveryAttempts) {
          this.attempts.set(id, attempt);
          error ??= `${id}: ${errorMessage(err)}`;
        } else {
          this.attempts.delete(id);
          this.drop(event, errorMessage(err));
          this.markSeen(id);
          warnings.push(`dropped ${id} after ${attempt} failed deliveries: ${errorMessage(err)}`);
        }
      } finally {
        this.delivering.delete(id);
      }
    }
    return { error, held };
  }

  private markSeen(id: string): void {
    this.seen.add(id);
    while (this.seen.size > this.seenLimit) {
      this.seen.delete(this.seen.values().next().value!);
    }
    if (this.seenPath) this.safeWrite(() => writeJsonAtomic(this.seenPath!, [...this.seen]));
  }

  private drop(event: V3Event, error: string): void {
    if (!this.droppedPath) return;
    this.safeWrite(() => {
      fs.mkdirSync(path.dirname(this.droppedPath!), { recursive: true });
      const line = { at: new Date(this.now()).toISOString(), error, event };
      fs.appendFileSync(this.droppedPath!, JSON.stringify(line) + '\n', 'utf8');
    });
  }

  private count(buckets: Buckets): void {
    const hour = Math.floor(this.now() / HOUR_MS);
    buckets[hour] = (buckets[hour] ?? 0) + 1;
    for (const key of Object.keys(buckets)) {
      if (Number(key) <= hour - 24) delete buckets[key];
    }
  }

  private last24h(buckets: Buckets): number {
    const oldest = Math.floor(this.now() / HOUR_MS) - 24;
    return Object.entries(buckets).reduce((sum, [hour, n]) => (Number(hour) > oldest ? sum + n : sum), 0);
  }

  private healthOf(entry: Entry): SenseHealth {
    const events24h = this.last24h(entry.events);
    let status: SenseStatus = 'ok';
    if (entry.lastPollAt === null) {
      status = 'quiet'; // nothing heard yet
    } else if (entry.consecutiveFailures >= this.brokenAfter) {
      status = 'broken';
    } else if (entry.consecutiveFailures > 0 || entry.lastError) {
      status = 'degraded';
    } else if (
      events24h === 0 &&
      entry.firstSuccessAt !== null &&
      this.now() - Date.parse(entry.firstSuccessAt) >= this.quietAfterMs
    ) {
      status = 'quiet';
    }
    return {
      id: entry.sense.id,
      source: entry.sense.source,
      status,
      consecutiveFailures: entry.consecutiveFailures,
      events24h,
      failures24h: this.last24h(entry.failures),
      lastPollAt: entry.lastPollAt,
      lastSuccessAt: entry.lastSuccessAt,
      ...(entry.lastError ? { lastError: entry.lastError } : {}),
    };
  }

  private persistHealth(): void {
    if (!this.healthPath) return;
    const snapshot: HealthSnapshot = {
      updatedAt: new Date(this.now()).toISOString(),
      senses: this.health(),
      history: Object.fromEntries(
        [...this.entries].map(([id, e]) => [
          id,
          { firstSuccessAt: e.firstSuccessAt, events: e.events, failures: e.failures },
        ]),
      ),
    };
    this.safeWrite(() => writeJsonAtomic(this.healthPath!, snapshot));
  }

  /** A full or read-only disk must not take the polling loop down. */
  private safeWrite(write: () => void): void {
    try {
      write();
    } catch (err) {
      console.error(`[senses] could not persist state: ${errorMessage(err)}`);
    }
  }
}
