import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type WatchKind = 'timer' | 'interval' | 'job';

/** All timestamps are epoch milliseconds. */
export interface Watch {
  id: string;
  kind: WatchKind;
  label: string;
  goalId?: string;
  fireAt: number;
  intervalMs?: number;
  createdAt: number;
  lastFiredAt?: number;
}

export interface ScheduleOptions {
  kind: WatchKind;
  label: string;
  goalId?: string;
  /** Absolute first fire time. Takes precedence over `delayMs`. */
  fireAt?: number;
  /** First fire time relative to now. Defaults to `intervalMs` when both times are omitted. */
  delayMs?: number;
  /** Required for `interval`, optional for a repeating `job`, rejected for `timer`. */
  intervalMs?: number;
}

const WATCH_KINDS: ReadonlySet<string> = new Set<WatchKind>(['timer', 'interval', 'job']);
const MAX_TIMESTAMP = 8.64e15; // largest value a Date can represent

function isTimestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_TIMESTAMP;
}

function isWatch(value: unknown): value is Watch {
  if (!value || typeof value !== 'object') return false;
  const w = value as Partial<Watch>;
  return (
    typeof w.id === 'string' &&
    typeof w.kind === 'string' &&
    WATCH_KINDS.has(w.kind) &&
    typeof w.label === 'string' &&
    isTimestamp(w.fireAt) &&
    (w.intervalMs === undefined || (Number.isFinite(w.intervalMs) && w.intervalMs > 0)) &&
    (w.kind !== 'interval' || w.intervalMs !== undefined)
  );
}

/**
 * Durable watch list persisted to `<workspaceDir>/watches.json`.
 *
 * Every call reads from disk and every change is written atomically, so watches
 * survive restarts and ones added by another process are picked up.
 */
export class V3Scheduler {
  readonly workspaceDir: string;
  readonly watchesPath: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.watchesPath = path.join(this.workspaceDir, 'watches.json');
    fs.mkdirSync(this.workspaceDir, { recursive: true });
  }

  schedule(opts: ScheduleOptions): Watch {
    const { kind, label, goalId, intervalMs } = opts;
    if (!WATCH_KINDS.has(kind)) {
      throw new Error(`Unknown watch kind "${kind}"`);
    }
    if (!label.trim()) {
      throw new Error('A watch needs a non-empty label');
    }
    if (intervalMs !== undefined && !(Number.isFinite(intervalMs) && intervalMs > 0)) {
      throw new Error(`intervalMs must be a positive number, got ${intervalMs}`);
    }
    if (kind === 'interval' && intervalMs === undefined) {
      throw new Error('An interval watch needs intervalMs');
    }
    if (kind === 'timer' && intervalMs !== undefined) {
      throw new Error('A timer watch is one-shot; use kind "interval" to repeat');
    }

    const now = Date.now();
    const offset = opts.delayMs ?? intervalMs;
    const fireAt = opts.fireAt ?? (offset === undefined ? undefined : now + offset);
    if (!isTimestamp(fireAt)) {
      throw new Error('A watch needs a valid fireAt, delayMs, or intervalMs');
    }

    const watch: Watch = {
      id: `watch_${randomUUID().slice(0, 12)}`,
      kind,
      label,
      ...(goalId !== undefined ? { goalId } : {}),
      fireAt,
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      createdAt: now,
    };
    this.write([...this.read(), watch]);
    return watch;
  }

  cancel(id: string): boolean {
    const watches = this.read();
    const remaining = watches.filter((w) => w.id !== id);
    if (remaining.length === watches.length) return false;
    this.write(remaining);
    return true;
  }

  get(id: string): Watch | undefined {
    return this.read().find((w) => w.id === id);
  }

  /** All watches, soonest first. */
  list(): Watch[] {
    return this.read().sort((a, b) => a.fireAt - b.fireAt);
  }

  /** Watches whose fire time has arrived, most overdue first. Does not modify them. */
  due(now: number = Date.now()): Watch[] {
    return this.list().filter((w) => w.fireAt <= now);
  }

  /**
   * Record that a watch fired. Repeating watches move to their next slot after
   * `now` (keeping their cadence, skipping missed slots); one-shot watches are
   * removed. Returns the updated or removed watch, or undefined if unknown.
   */
  markFired(id: string, now: number = Date.now()): Watch | undefined {
    const watches = this.read();
    const index = watches.findIndex((w) => w.id === id);
    if (index === -1) return undefined;

    const watch = watches[index];
    const fired: Watch = { ...watch, lastFiredAt: now };

    if (watch.intervalMs === undefined) {
      watches.splice(index, 1);
    } else {
      const missed = Math.max(0, Math.floor((now - watch.fireAt) / watch.intervalMs));
      fired.fireAt = watch.fireAt + (missed + 1) * watch.intervalMs;
      watches[index] = fired;
    }

    this.write(watches);
    return fired;
  }

  /**
   * A missing file means no watches. An unreadable or malformed one throws, so
   * the next write can never silently erase what was scheduled.
   */
  private read(): Watch[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.watchesPath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Corrupt watch file ${this.watchesPath}: ${(err as Error).message}`);
    }
    if (!Array.isArray(parsed) || !parsed.every(isWatch)) {
      throw new Error(`Corrupt watch file ${this.watchesPath}: expected an array of watches`);
    }
    return parsed;
  }

  private write(watches: Watch[]): void {
    fs.mkdirSync(this.workspaceDir, { recursive: true });
    const tmpPath = `${this.watchesPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(watches, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, this.watchesPath);
  }
}
