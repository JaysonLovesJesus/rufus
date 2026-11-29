import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FileCheckpointStore,
  HumanSuspendError,
  MeaningJIT,
  MemoryCheckpointStore,
  ReplayModelProvider,
  RufusRuntime,
  SemanticCache,
  buildModule,
  formatDiagnostic,
  type Budget,
  type CheckpointStore,
  type ModelProvider,
  type RuntimeStats,
  type TraceEvent,
} from '../../lang/src/index';
import { RufusV3Store, type V3Event } from './store';

export interface PlanInput {
  summary: string;
  action: string;
  target: string;
  detail: string;
}

export interface RufusV3EngineOptions {
  workspaceDir: string;
  provider: ModelProvider;
  budget?: Budget;
  onSend?: (msg: string) => void | Promise<void>;
  onExecute?: (plan: PlanInput) => unknown | Promise<unknown>;
  onArchive?: (id: string) => void | Promise<void>;
  rfPath?: string;
}

export interface CompletedRunOutcome {
  status: 'completed';
  runId: string;
  sentMessages: string[];
  executedPlans: PlanInput[];
  archivedIds: string[];
  stats: RuntimeStats;
  trace: TraceEvent[];
}

export interface SuspendedRunOutcome {
  status: 'suspended';
  runId: string;
  stepId: string;
  question: string;
  stats: RuntimeStats;
  trace: TraceEvent[];
}

export type RunOutcome = CompletedRunOutcome | SuspendedRunOutcome;

interface CompiledRufusModule extends Record<string, unknown> {
  on_event: (event: V3Event) => Promise<unknown>;
}

const DEFAULT_RF_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../rufus.rf',
);

export class RufusV3Engine {
  readonly store: RufusV3Store;
  readonly checkpoints: FileCheckpointStore;
  readonly rfPath: string;

  private readonly provider: ModelProvider;
  private readonly budget?: Budget;
  private readonly onSend?: (msg: string) => void | Promise<void>;
  private readonly onExecute?: (plan: PlanInput) => unknown | Promise<unknown>;
  private readonly onArchive?: (id: string) => void | Promise<void>;
  private readonly cache = new SemanticCache();
  private readonly jit = new MeaningJIT();
  private readonly compiled: ReturnType<typeof buildModule<CompiledRufusModule>>;

  constructor(opts: RufusV3EngineOptions) {
    this.store = new RufusV3Store(opts.workspaceDir);
    this.checkpoints = new FileCheckpointStore(this.store.checkpointsPath);
    this.provider = opts.provider;
    this.budget = opts.budget;
    this.onSend = opts.onSend;
    this.onExecute = opts.onExecute;
    this.onArchive = opts.onArchive;
    this.rfPath = path.resolve(opts.rfPath ?? DEFAULT_RF_PATH);

    const source = fs.readFileSync(this.rfPath, 'utf8');
    const built = buildModule<CompiledRufusModule>(source, this.rfPath);
    const errors = built.diagnostics.filter((d) => d.severity === 'error');
    if (errors.length > 0) {
      const formatted = errors.map((d) => formatDiagnostic(d)).join('\n');
      throw new Error(`Failed to compile ${this.rfPath} (${errors.length} error(s)):\n${formatted}`);
    }
    this.compiled = built;
  }

  private createHostEnv(
    captures: {
      sentMessages: string[];
      executedPlans: PlanInput[];
      archivedIds: string[];
    },
    opts: { dryRun: boolean },
  ): Record<string, unknown> {
    return {
      goals: {
        list: () => this.store.listGoals(),
        add: (title: string, target: string) => {
          if (opts.dryRun) {
            return { ok: true, dryRun: true, title, target };
          }
          const goal = this.store.addGoal({ title, target });
          return { ok: true, id: goal.id, goal };
        },
      },
      memory: {
        recent: (limit = 20) => this.store.recentEvents(limit),
      },
      actions: {
        execute: async (plan: PlanInput) => {
          captures.executedPlans.push(plan);
          if (opts.dryRun) {
            return { ok: true, dryRun: true, plan };
          }
          const result = this.onExecute
            ? await this.onExecute(plan)
            : { executed: true, plan };
          return {
            ok: true,
            action: plan.action,
            target: plan.target,
            summary: plan.summary,
            result,
          };
        },
      },
      owner: {
        send: async (msg: string) => {
          captures.sentMessages.push(msg);
          if (!opts.dryRun && this.onSend) {
            await this.onSend(msg);
          }
          return { ok: true, sent: true, msg };
        },
      },
      inbox: {
        archive: async (id: string) => {
          captures.archivedIds.push(id);
          if (!opts.dryRun && this.onArchive) {
            await this.onArchive(id);
          }
          return { ok: true, archived: true, id };
        },
      },
    };
  }

  private async executeRun(params: {
    event: V3Event;
    runId: string;
    provider: ModelProvider;
    checkpoints: CheckpointStore;
    dryRun: boolean;
    enableCache: boolean;
    enableJit: boolean;
  }): Promise<RunOutcome> {
    const sentMessages: string[] = [];
    const executedPlans: PlanInput[] = [];
    const archivedIds: string[] = [];

    const rt = new RufusRuntime({
      runId: params.runId,
      provider: params.provider,
      checkpoints: params.checkpoints,
      budget: this.budget,
      cache: params.enableCache ? this.cache : undefined,
      enableCache: params.enableCache,
      jit: params.enableJit ? this.jit : undefined,
      enableJit: params.enableJit,
    });

    const env = this.createHostEnv(
      { sentMessages, executedPlans, archivedIds },
      { dryRun: params.dryRun },
    );
    const mod = this.compiled.instantiate(rt, env);

    try {
      await mod.on_event(params.event);
      await rt.waitAll();
    } catch (err) {
      if (err instanceof HumanSuspendError) {
        const stats = rt.stats();
        const trace = [...rt.trace];
        if (!params.dryRun) {
          this.store.savePending({
            runId: params.runId,
            stepId: err.stepId,
            question: err.question,
            event: params.event,
            refs: err.refs,
            createdAt: new Date().toISOString(),
          });
          this.store.appendTrace({
            runId: params.runId,
            at: new Date().toISOString(),
            event: params.event,
            status: 'suspended',
            stats,
            trace,
          });
        }
        return {
          status: 'suspended',
          runId: params.runId,
          stepId: err.stepId,
          question: err.question,
          stats,
          trace,
        };
      }
      throw err;
    }

    const stats = rt.stats();
    const trace = [...rt.trace];
    if (!params.dryRun) {
      this.store.removePending(params.runId);
      this.store.appendTrace({
        runId: params.runId,
        at: new Date().toISOString(),
        event: params.event,
        status: 'completed',
        stats,
        trace,
      });
    }

    return {
      status: 'completed',
      runId: params.runId,
      sentMessages,
      executedPlans,
      archivedIds,
      stats,
      trace,
    };
  }

  async ingest(event: V3Event, opts?: { runId?: string }): Promise<RunOutcome> {
    const isResuming =
      opts?.runId !== undefined && this.store.getPending(opts.runId) !== undefined;
    const runId = opts?.runId ?? `run_${randomUUID()}`;

    if (!isResuming) {
      this.store.recordEvent(event);
    }

    return this.executeRun({
      event,
      runId,
      provider: this.provider,
      checkpoints: this.checkpoints,
      dryRun: false,
      enableCache: true,
      enableJit: true,
    });
  }

  async answerHuman(runId: string, answer: boolean | string): Promise<RunOutcome> {
    const pending = this.store.getPending(runId);
    if (!pending) {
      throw new Error(`No pending human question found for runId "${runId}"`);
    }

    const rt = new RufusRuntime({
      runId,
      provider: this.provider,
      checkpoints: this.checkpoints,
      budget: this.budget,
    });
    await rt.provideHumanAnswer(runId, pending.stepId, answer);

    return this.executeRun({
      event: pending.event,
      runId,
      provider: this.provider,
      checkpoints: this.checkpoints,
      dryRun: false,
      enableCache: true,
      enableJit: true,
    });
  }

  async replay(runId: string): Promise<RunOutcome> {
    const record = this.store.getTrace(runId);
    if (!record) {
      throw new Error(`No recorded trace found for runId "${runId}"`);
    }

    const replayProvider = new ReplayModelProvider(record.trace);
    const replayCheckpoints = new MemoryCheckpointStore();

    // Seed any recorded human answers so replaying a resumed run completes deterministically
    for (const ev of record.trace) {
      if (ev.kind === 'ask' && ev.target === 'human' && ev.stepId) {
        replayCheckpoints.set(runId, ev.stepId, ev.output);
      }
    }

    return this.executeRun({
      event: record.event,
      runId,
      provider: replayProvider,
      checkpoints: replayCheckpoints,
      dryRun: true,
      enableCache: false,
      enableJit: false,
    });
  }
}
