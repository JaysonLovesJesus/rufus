import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ModelProvider } from '../../lang/src/index';
import type { BenchmarkReport } from './benchmark';
import { RufusV3Engine, type RufusV3EngineOptions, type RunOutcome } from './engine';
import { RufusMind } from './mind';
import { V3Scheduler, type Watch } from './scheduler';
import type { V3Event } from './store';

export const DEFAULT_V3_PORT = 8788;
export const REM_SLEEP_WATCH_LABEL = 'rem:sleep';

const DAY_MS = 24 * 60 * 60 * 1_000;

const HOST = '127.0.0.1';
const DEFAULT_TICK_MS = 1_000;
const DEFAULT_RETRY_BASE_MS = 30_000;
const MAX_RETRY_MS = 15 * 60_000;
const UPCOMING_WATCH_LIMIT = 10;
const RECENT_TRACE_LIMIT = 20;
const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** An event source the daemon can run. */
export interface V3Sense {
  name: string;
  /**
   * Begin listening, resolving once ready. `emit` resolves when Rufus has
   * handled the event and rejects if it could not, so a sense should only
   * acknowledge or advance its cursor after it resolves.
   */
  start(emit: (event: V3Event) => Promise<RunOutcome>): void | Promise<void>;
  stop(): void | Promise<void>;
}

export interface RemSleepOptions {
  /** Schedule a daily nightly REM-sleep benchmark cycle while the owner sleeps. */
  enabled?: boolean;
  /** Local hour (0–23) to run nightly REM sleep. Defaults to 2 (2:00 AM). */
  hourLocal?: number;
  /** Path to local real-life benchmark suite JSON. Defaults to ~/.rufus/benchmarks/real-life.json. */
  fixturePath?: string;
  useLlmJudge?: boolean;
  onComplete?: (report: BenchmarkReport, morningSummary: string) => void | Promise<void>;
}

export interface RufusV3DaemonOptions extends RufusV3EngineOptions {
  /** Loopback HTTP port. Defaults to 8788; 0 picks a free one. */
  port?: number;
  tickMs?: number;
  /** First retry delay for a watch whose run failed; doubles up to 15 minutes. */
  retryBaseMs?: number;
  senses?: V3Sense[];
  remSleep?: RemSleepOptions;
  onOutcome?: (outcome: RunOutcome, event: V3Event) => void | Promise<void>;
  onError?: (error: unknown, context: string) => void;
}

export interface V3Health {
  ok: true;
  version: 'v3';
  uptimeMs: number;
}

export interface V3Status {
  goals: number;
  pending: number;
  upcomingWatches: Watch[];
  recentTraces: number;
}

export function watchToEvent(watch: Watch): V3Event {
  return {
    id: `${watch.id}@${watch.fireAt}`,
    source: `scheduler:${watch.kind}`,
    subject: watch.label,
    body: `Scheduled ${watch.kind} is due: ${watch.label}`,
    at: new Date(watch.fireAt).toISOString(),
    meta: {
      watchId: watch.id,
      kind: watch.kind,
      fireAt: watch.fireAt,
      ...(watch.goalId !== undefined ? { goalId: watch.goalId } : {}),
    },
  };
}

export class RufusV3Daemon {
  readonly engine: RufusV3Engine;
  readonly scheduler: V3Scheduler;
  readonly mind: RufusMind;

  private readonly provider: ModelProvider;
  private readonly requestedPort: number;
  private readonly tickMs: number;
  private readonly retryBaseMs: number;
  private readonly senses: V3Sense[];
  private readonly remSleep?: RemSleepOptions;
  private readonly onOutcome?: RufusV3DaemonOptions['onOutcome'];
  private readonly onError: (error: unknown, context: string) => void;

  private server?: http.Server;
  private timer?: NodeJS.Timeout;
  private startedAt?: number;
  private acceptingSenseEvents = false;
  private stopping = false;
  private activeTick?: Promise<void>;
  /** Tail of the run queue: the engine handles one event at a time. */
  private runQueue: Promise<unknown> = Promise.resolve();
  /** Serializes start() and stop() so they never interleave. */
  private lifecycle: Promise<unknown> = Promise.resolve();
  private readonly retries = new Map<string, { attempts: number; notBefore: number }>();

  constructor(opts: RufusV3DaemonOptions) {
    this.engine = new RufusV3Engine(opts);
    this.scheduler = new V3Scheduler(opts.workspaceDir);
    this.mind = new RufusMind(opts.workspaceDir);
    this.provider = opts.provider;
    this.requestedPort = opts.port ?? DEFAULT_V3_PORT;
    this.tickMs = opts.tickMs ?? DEFAULT_TICK_MS;
    this.retryBaseMs = opts.retryBaseMs ?? DEFAULT_RETRY_BASE_MS;
    this.senses = opts.senses ?? [];
    this.remSleep = opts.remSleep;
    this.onOutcome = opts.onOutcome;
    this.onError =
      opts.onError ??
      ((error, context) => {
        console.error(`[rufus] ${context}:`, error);
      });
  }

  /** The bound port while running, otherwise undefined. */
  get port(): number | undefined {
    const address = this.server?.address();
    return address && typeof address === 'object' ? address.port : undefined;
  }

  start(): Promise<void> {
    return this.serialize(() => this.doStart());
  }

  /** Stops senses, the tick and the server, then waits for in-flight runs. */
  stop(): Promise<void> {
    return this.serialize(() => this.doStop());
  }

  /** Run an event through the engine, after any runs already queued. */
  ingest(event: V3Event, opts?: { runId?: string }): Promise<RunOutcome> {
    const run = this.runQueue.then(async () => {
      const outcome = await this.engine.ingest(event, opts);
      try {
        await this.onOutcome?.(outcome, event);
      } catch (err) {
        // The run already happened; a listener failure must not cause a retry.
        this.onError(err, `onOutcome for ${event.id}`);
      }
      return outcome;
    });
    this.runQueue = run.catch(() => {});
    return run;
  }

  /**
   * Fire every due watch. Never rejects; calls made while a tick is running
   * share it.
   */
  tick(now: number = Date.now()): Promise<void> {
    this.activeTick ??= this.fireDueWatches(now)
      .catch((err) => this.onError(err, 'scheduler tick'))
      .finally(() => {
        this.activeTick = undefined;
      });
    return this.activeTick;
  }

  health(): V3Health {
    return {
      ok: true,
      version: 'v3',
      uptimeMs: this.startedAt === undefined ? 0 : Date.now() - this.startedAt,
    };
  }

  status(): V3Status {
    const { store } = this.engine;
    return {
      goals: store.listGoals().length,
      pending: store.listPending().length,
      upcomingWatches: this.scheduler.list().slice(0, UPCOMING_WATCH_LIMIT),
      recentTraces: store.recentTraces(RECENT_TRACE_LIMIT).length,
    };
  }

  private serialize(op: () => Promise<void>): Promise<void> {
    const next = this.lifecycle.then(op);
    this.lifecycle = next.catch(() => {});
    return next;
  }

  /** Run the nightly REM-sleep benchmark cycle on demand (or from the nightly watch). */
  async runRemSleep(): Promise<{ report: BenchmarkReport; morningSummary: string }> {
    const fixturePath =
      this.remSleep?.fixturePath ??
      path.join(os.homedir(), '.rufus', 'benchmarks', 'real-life.json');
    const result = await this.mind.runRemSleep({
      fixturePath,
      provider: this.provider,
      useLlmJudge: this.remSleep?.useLlmJudge ?? true,
    });
    if (this.remSleep?.onComplete) {
      await this.remSleep.onComplete(result.report, result.morningSummary);
    }
    return result;
  }

  private ensureRemSleepWatch(): void {
    if (!this.remSleep?.enabled) return;
    const existing = this.scheduler.list().find((w) => w.label === REM_SLEEP_WATCH_LABEL);
    if (existing) return;

    const hour = Math.max(0, Math.min(23, Math.floor(this.remSleep.hourLocal ?? 2)));
    const next = new Date();
    next.setHours(hour, 0, 0, 0);
    if (next.getTime() <= Date.now()) {
      next.setDate(next.getDate() + 1);
    }
    this.scheduler.schedule({
      kind: 'interval',
      label: REM_SLEEP_WATCH_LABEL,
      fireAt: next.getTime(),
      intervalMs: DAY_MS,
    });
  }

  private async doStart(): Promise<void> {
    if (this.server) return;
    this.stopping = false;
    this.ensureRemSleepWatch();
    this.server = await this.listen();
    this.startedAt = Date.now();
    this.acceptingSenseEvents = true;

    const started: V3Sense[] = [];
    try {
      for (const sense of this.senses) {
        await sense.start((event) => this.emitFromSense(sense, event));
        started.push(sense);
      }
    } catch (err) {
      await this.shutdown(started);
      throw err;
    }

    this.timer = setInterval(() => void this.tick(), this.tickMs);
    void this.tick();
  }

  private async doStop(): Promise<void> {
    if (!this.server) return;
    await this.shutdown(this.senses);
  }

  private async shutdown(senses: V3Sense[]): Promise<void> {
    this.stopping = true;
    this.acceptingSenseEvents = false;
    clearInterval(this.timer);
    this.timer = undefined;

    for (const sense of senses) {
      try {
        await sense.stop();
      } catch (err) {
        this.onError(err, `stopping sense ${sense.name}`);
      }
    }

    const server = this.server;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }

    await this.activeTick;
    await this.runQueue;
    this.server = undefined;
    this.startedAt = undefined;
    this.stopping = false;
  }

  private queueRun(op: () => Promise<RunOutcome>): Promise<RunOutcome> {
    const run = this.runQueue.then(op);
    this.runQueue = run.catch(() => {});
    return run;
  }

  private emitFromSense(sense: V3Sense, event: V3Event): Promise<RunOutcome> {
    if (!this.acceptingSenseEvents) {
      const err = Promise.reject(new Error('Rufus v3 daemon is not accepting events'));
      err.catch((e) => this.onError(e, `event ${event.id} from sense ${sense.name}`));
      return err;
    }

    // Route explicit Telegram approval replies directly to the suspended run
    const approval = event.meta?.approval as { runId?: string; answer?: boolean | null } | undefined;
    if (approval && typeof approval.answer === 'boolean') {
      const targetRunId = approval.runId ?? this.engine.store.listPending()[0]?.runId;
      if (targetRunId) {
        const resumed = this.queueRun(async () => {
          const outcome = await this.engine.answerHuman(targetRunId, approval.answer as boolean);
          if (this.onOutcome) await this.onOutcome(outcome, event);
          return outcome;
        });
        resumed.catch((err: unknown) => this.onError(err, `approval ${targetRunId} from sense ${sense.name}`));
        return resumed;
      }
    }

    // Record low-signal active-app switches in store without waking the LLM
    if (event.source === 'active-app') {
      return this.queueRun(async (): Promise<RunOutcome> => {
        this.engine.store.recordEvent(event);
        return {
          status: 'completed',
          runId: `run_${event.id}`,
          sentMessages: [],
          executedPlans: [],
          archivedIds: [],
          stats: { totalCostUsd: 0, turns: 0, cacheHits: 0, jitHits: 0, writeSteps: 0, traceCount: 0 },
          trace: [],
        };
      });
    }

    const run = this.ingest(event, { runId: `run_${event.id}` });
    // Handled here too, so a sense that does not await emit cannot crash the process.
    run.catch((err) => this.onError(err, `event ${event.id} from sense ${sense.name}`));
    return run;
  }

  /**
   * A watch is marked fired only after its run completes or suspends for a human.
   * Each occurrence has a fixed runId, so re-running it after a crash or failure
   * reuses the checkpointed write steps instead of repeating them.
   */
  private async fireDueWatches(now: number): Promise<void> {
    for (const candidate of this.scheduler.due(now)) {
      if (this.stopping) return;

      // An earlier run in this tick may have taken a while: re-check it still stands.
      const watch = this.scheduler.get(candidate.id);
      if (!watch || watch.fireAt > now) continue;

      const event = watchToEvent(watch);
      const retry = this.retries.get(event.id);
      if (retry && now < retry.notBefore) continue;

      try {
        if (watch.label === REM_SLEEP_WATCH_LABEL) {
          await this.runRemSleep();
        } else {
          await this.ingest(event, { runId: `run_${event.id}` });
        }
        this.scheduler.markFired(watch.id, Math.max(now, Date.now()));
        this.retries.delete(event.id);
      } catch (err) {
        const attempts = (retry?.attempts ?? 0) + 1;
        const delay = Math.min(this.retryBaseMs * 2 ** (attempts - 1), MAX_RETRY_MS);
        this.retries.set(event.id, { attempts, notBefore: Math.max(now, Date.now()) + delay });
        this.onError(err, `watch ${watch.id} (attempt ${attempts})`);
      }
    }
  }

  private listen(): Promise<http.Server> {
    const server = http.createServer((req, res) => this.handleRequest(req, res));
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, HOST, () => {
        server.off('error', reject);
        server.on('error', (err) => this.onError(err, 'http server'));
        resolve(server);
      });
    });
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const send = (code: number, body: unknown): void => {
      res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };

    // Binding to loopback does not stop DNS rebinding from a browser; checking Host does.
    const hostname = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
    if (!LOOPBACK_HOSTNAMES.has(hostname)) {
      send(403, { ok: false, error: 'forbidden host' });
      return;
    }
    if (req.method !== 'GET') {
      send(405, { ok: false, error: 'method not allowed' });
      return;
    }

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const route = url.pathname;
    try {
      if (route === '/health') send(200, this.health());
      else if (route === '/status') send(200, this.status());
      else if (route === '/mind') send(200, this.mind.summary());
      else if (route === '/mind/code') {
        const mod = url.searchParams.get('module') ?? 'world/trust.rf';
        send(200, { module: mod, source: this.mind.readCode(mod) });
      } else if (route === '/mind/history') {
        const q = url.searchParams.get('q') ?? '';
        send(200, { receipts: this.mind.queryHistory(q) });
      } else send(404, { ok: false, error: 'not found' });
    } catch (err) {
      this.onError(err, `GET ${route}`);
      send(500, { ok: false, error: 'internal error' });
    }
  }
}
