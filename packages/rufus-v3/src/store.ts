import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RuntimeStats, TraceEvent } from '../../lang/src/index';

export interface V3Event {
  id: string;
  source: string;
  from?: string;
  subject?: string;
  body: string;
  at?: string;
  meta?: Record<string, unknown>;
  [key: string]: unknown;
}

export type GoalStatus = 'active' | 'done' | 'closed' | 'paused';

export interface V3Goal {
  id: string;
  title: string;
  target: string;
  status: GoalStatus;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
}

export interface AddGoalInput {
  title: string;
  target: string;
}

export type GoalPatch = Partial<Pick<V3Goal, 'title' | 'target' | 'status'>>;

export interface PendingHuman {
  runId: string;
  stepId: string;
  question: string;
  event: V3Event;
  refs: Record<string, unknown>;
  createdAt: string;
}

export interface SavePendingInput {
  runId: string;
  stepId: string;
  question: string;
  event: V3Event;
  refs?: Record<string, unknown>;
  createdAt?: string;
}

export type TraceStatus = 'completed' | 'suspended' | 'failed';

export interface TraceRecord {
  runId: string;
  at: string;
  event: V3Event;
  status: TraceStatus;
  stats: RuntimeStats;
  trace: TraceEvent[];
}

export class RufusV3Store {
  readonly workspaceDir: string;
  readonly checkpointsPath: string;

  private readonly goalsPath: string;
  private readonly eventsPath: string;
  private readonly pendingPath: string;
  private readonly tracesPath: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.goalsPath = path.join(this.workspaceDir, 'goals.json');
    this.eventsPath = path.join(this.workspaceDir, 'events.jsonl');
    this.pendingPath = path.join(this.workspaceDir, 'pending-human.json');
    this.tracesPath = path.join(this.workspaceDir, 'traces.jsonl');
    this.checkpointsPath = path.join(this.workspaceDir, 'checkpoints.json');
    this.ensureDir();
  }

  private ensureDir(): void {
    if (!fs.existsSync(this.workspaceDir)) {
      fs.mkdirSync(this.workspaceDir, { recursive: true });
    }
  }

  private readJson<T>(filePath: string, fallback: T): T {
    try {
      if (!fs.existsSync(filePath)) return fallback;
      const raw = fs.readFileSync(filePath, 'utf8').trim();
      if (!raw) return fallback;
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }

  private writeJsonAtomic(filePath: string, data: unknown): void {
    this.ensureDir();
    const suffix = `${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
    const tmpPath = `${filePath}.${suffix}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  private appendJsonl(filePath: string, entry: unknown): void {
    this.ensureDir();
    fs.appendFileSync(filePath, JSON.stringify(entry) + '\n', 'utf8');
  }

  private readJsonl<T>(filePath: string): T[] {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8');
    const items: T[] = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed) as T);
      } catch {
        // Ignore malformed trailing lines
      }
    }
    return items;
  }

  // ------------------------------------------------------------------ Goals (goals.json)

  listGoals(): V3Goal[] {
    const goals = this.readJson<V3Goal[]>(this.goalsPath, []);
    return Array.isArray(goals) ? goals : [];
  }

  addGoal(input: AddGoalInput): V3Goal {
    const goals = this.listGoals();
    const now = new Date().toISOString();
    const goal: V3Goal = {
      id: `goal_${randomUUID().slice(0, 8)}`,
      title: input.title,
      target: input.target,
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    goals.push(goal);
    this.writeJsonAtomic(this.goalsPath, goals);
    return goal;
  }

  updateGoal(id: string, patch: GoalPatch): V3Goal | null {
    const goals = this.listGoals();
    const idx = goals.findIndex((g) => g.id === id);
    if (idx === -1) return null;

    const existing = goals[idx];
    const now = new Date().toISOString();
    const updated: V3Goal = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.target !== undefined ? { target: patch.target } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedAt: now,
      ...(patch.status === 'closed' && !existing.closedAt ? { closedAt: now } : {}),
    };
    goals[idx] = updated;
    this.writeJsonAtomic(this.goalsPath, goals);
    return updated;
  }

  closeGoal(id: string): V3Goal | null {
    return this.updateGoal(id, { status: 'closed' });
  }

  // ------------------------------------------------------------------ Events (events.jsonl)

  recordEvent(ev: V3Event): V3Event {
    const stored: V3Event = {
      ...ev,
      at: ev.at ?? new Date().toISOString(),
    };
    this.appendJsonl(this.eventsPath, stored);
    return stored;
  }

  recentEvents(limit = 20): V3Event[] {
    if (limit <= 0) return [];
    const all = this.readJsonl<V3Event>(this.eventsPath);
    return all.slice(-limit);
  }

  // ------------------------------------------------------------------ Pending Human (pending-human.json)

  private readPendingMap(): Record<string, PendingHuman> {
    const raw = this.readJson<Record<string, PendingHuman>>(this.pendingPath, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  savePending(input: SavePendingInput): PendingHuman {
    const map = this.readPendingMap();
    const entry: PendingHuman = {
      runId: input.runId,
      stepId: input.stepId,
      question: input.question,
      event: input.event,
      refs: input.refs ?? {},
      createdAt: input.createdAt ?? new Date().toISOString(),
    };
    map[entry.runId] = entry;
    this.writeJsonAtomic(this.pendingPath, map);
    return entry;
  }

  listPending(): PendingHuman[] {
    return Object.values(this.readPendingMap()).sort((a, b) =>
      a.createdAt.localeCompare(b.createdAt),
    );
  }

  getPending(runId: string): PendingHuman | undefined {
    return this.readPendingMap()[runId];
  }

  removePending(runId: string): boolean {
    const map = this.readPendingMap();
    if (!Object.prototype.hasOwnProperty.call(map, runId)) {
      return false;
    }
    delete map[runId];
    this.writeJsonAtomic(this.pendingPath, map);
    return true;
  }

  // ------------------------------------------------------------------ Traces (traces.jsonl)

  appendTrace(record: TraceRecord): TraceRecord {
    const stored: TraceRecord = {
      ...record,
      at: record.at ?? new Date().toISOString(),
    };
    this.appendJsonl(this.tracesPath, stored);
    return stored;
  }

  getTrace(runId: string): TraceRecord | undefined {
    const all = this.readJsonl<TraceRecord>(this.tracesPath);
    for (let i = all.length - 1; i >= 0; i--) {
      if (all[i].runId === runId) {
        return all[i];
      }
    }
    return undefined;
  }

  recentTraces(limit = 20): TraceRecord[] {
    if (limit <= 0) return [];
    const all = this.readJsonl<TraceRecord>(this.tracesPath);
    return all.slice(-limit);
  }
}
