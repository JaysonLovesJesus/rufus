/**
 * Rufus Self-Aware `.rf` Mind, Immutable Receipt Ledger & REM-Sleep Loop.
 *
 * - Understanding = executable `.rf` modules under `<workspaceDir>/world/*.rf`
 *   (compile-gated in sandbox mode so Rufus can never corrupt its own mind).
 * - Memory/Audit = immutable `<workspaceDir>/receipts.jsonl` ledger of every
 *   real tool read/write execution.
 * - REM Sleep = `<workspaceDir>/benchmarks/captured.json` + nightly benchmark
 *   runner that turns daily corrections into permanent regression tests.
 */

import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  buildModule,
  formatDiagnostic,
  type ModelProvider,
} from '../../lang/src/index';
import {
  runJarvisBenchmark,
  type BenchmarkReport,
  type BenchmarkScenario,
  type BenchmarkSuite,
} from './benchmark';
import type { ToolReceipt } from './synthesizer';

export interface LedgerReceipt {
  id: string;
  at: string;
  runId?: string;
  tool: string;
  effect: 'read' | 'write';
  args: unknown[];
  result: unknown;
  reason?: string;
  trustLevel?: string;
}

export interface UpdateCodeResult {
  ok: boolean;
  compiled: boolean;
  module: string;
  bytes?: number;
  diagnostics?: string[];
  error?: string;
}

export interface CapturedBenchmarkRecord {
  id: string;
  capturedAt: string;
  scenario: Record<string, unknown>;
}

export interface MindSummary {
  modules: string[];
  receiptCount: number;
  capturedBenchmarks: number;
  lastRemSleep?: {
    ranAt: string;
    scenarioCount: number;
    overall: number;
    totalCostUsd: number;
  };
}

const DEFAULT_WORLD_MODULES: Readonly<Record<string, string>> = {
  'world/trust.rf': `// Rufus live trust policy (executable .rf understanding)
fn trust_policy() {
  return {
    calendar: "act_and_report",
    gmailArchive: "act_and_report",
    watchAdd: "act_and_report",
    systemStopDaemon: "ask_first",
    chatsSend: "never_auto"
  };
}
`,
  'world/sabbath.rf': `// Rufus live Sabbath & focus-window policy
fn sabbath_policy() {
  return {
    start: "Friday sunset",
    end: "Saturday 18:05 EST",
    deferNonUrgentWithWatch: true,
    breakThroughOnlyFor: "genuine emergency within 24h"
  };
}
`,
};

function normalizeModulePath(moduleName: string): string {
  const cleaned = moduleName.replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!cleaned) throw new Error('Module name cannot be empty');
  const withPrefix = cleaned.startsWith('world/') ? cleaned : `world/${cleaned}`;
  const withExt = withPrefix.endsWith('.rf') ? withPrefix : `${withPrefix}.rf`;
  if (withExt.includes('..') || !/^world\/[a-zA-Z0-9._/-]+\.rf$/.test(withExt)) {
    throw new Error(`Invalid .rf module path: ${moduleName}`);
  }
  return withExt;
}

function stripCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:rf|rufus|rust|ts|js)?\s*\n([\s\S]*?)```/i);
  return (fenced ? fenced[1] : trimmed).trim();
}

export class RufusMind {
  readonly workspaceDir: string;
  readonly worldDir: string;
  readonly receiptsPath: string;
  readonly benchmarksDir: string;
  readonly capturedBenchmarksPath: string;
  readonly lastRemReportPath: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
    this.worldDir = path.join(this.workspaceDir, 'world');
    this.receiptsPath = path.join(this.workspaceDir, 'receipts.jsonl');
    this.benchmarksDir = path.join(this.workspaceDir, 'benchmarks');
    this.capturedBenchmarksPath = path.join(this.benchmarksDir, 'captured.json');
    this.lastRemReportPath = path.join(this.benchmarksDir, 'rem-latest.json');
    fs.mkdirSync(this.worldDir, { recursive: true });
    fs.mkdirSync(this.benchmarksDir, { recursive: true });
    this.seedDefaults();
  }

  private seedDefaults(): void {
    for (const [relPath, source] of Object.entries(DEFAULT_WORLD_MODULES)) {
      const fullPath = path.join(this.workspaceDir, relPath);
      if (!fs.existsSync(fullPath)) {
        fs.mkdirSync(path.dirname(fullPath), { recursive: true });
        fs.writeFileSync(fullPath, source, 'utf8');
      }
    }
  }

  // ------------------------------------------------------------------ Self-Awareness (.rf Code)

  listModules(): string[] {
    if (!fs.existsSync(this.worldDir)) return [];
    const found: string[] = [];
    const walk = (dir: string, relPrefix: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          walk(path.join(dir, entry.name), rel);
        } else if (entry.isFile() && entry.name.endsWith('.rf')) {
          found.push(`world/${rel}`);
        }
      }
    };
    walk(this.worldDir, '');
    return found.sort();
  }

  readCode(moduleName: string): string {
    const rel = normalizeModulePath(moduleName);
    const fullPath = path.join(this.workspaceDir, rel);
    if (!fs.existsSync(fullPath)) {
      return `// Module ${rel} does not exist yet.`;
    }
    return fs.readFileSync(fullPath, 'utf8');
  }

  /**
   * Compile-gated self-edit: parses & checks `updatedSource` in sandbox mode
   * before writing atomically to `<workspaceDir>/world/*.rf`.
   */
  updateCode(moduleName: string, updatedSource: string): UpdateCodeResult {
    let rel: string;
    try {
      rel = normalizeModulePath(moduleName);
    } catch (err) {
      return {
        ok: false,
        compiled: false,
        module: moduleName,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    const cleaned = stripCodeFences(updatedSource);
    const built = buildModule(cleaned, rel, { sandbox: true });
    const errors = built.diagnostics.filter((d) => d.severity === 'error');
    if (errors.length > 0) {
      return {
        ok: false,
        compiled: false,
        module: rel,
        diagnostics: errors.map((d) => formatDiagnostic(d)),
      };
    }

    const fullPath = path.join(this.workspaceDir, rel);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const tmpPath = `${fullPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, cleaned + '\n', 'utf8');
    fs.renameSync(tmpPath, fullPath);

    return {
      ok: true,
      compiled: true,
      module: rel,
      bytes: cleaned.length,
    };
  }

  // ------------------------------------------------------------------ Immutable Receipt Ledger

  recordReceipt(input: Omit<LedgerReceipt, 'id' | 'at'> & { at?: string }): LedgerReceipt {
    const receipt: LedgerReceipt = {
      id: `rcpt_${randomUUID().slice(0, 12)}`,
      at: input.at ?? new Date().toISOString(),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      tool: input.tool,
      effect: input.effect,
      args: input.args,
      result: input.result,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(input.trustLevel !== undefined ? { trustLevel: input.trustLevel } : {}),
    };
    fs.appendFileSync(this.receiptsPath, JSON.stringify(receipt) + '\n', 'utf8');
    return receipt;
  }

  recordToolReceipts(receipts: ToolReceipt[], runId?: string): void {
    for (const r of receipts) {
      this.recordReceipt({
        runId,
        at: r.at,
        tool: r.tool,
        effect: r.effect,
        args: r.args,
        result: r.result,
      });
    }
  }

  queryHistory(query = '', limit = 25): LedgerReceipt[] {
    if (!fs.existsSync(this.receiptsPath)) return [];
    const lines = fs.readFileSync(this.receiptsPath, 'utf8').split('\n');
    const all: LedgerReceipt[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        all.push(JSON.parse(trimmed) as LedgerReceipt);
      } catch {
        // Ignore malformed trailing lines
      }
    }
    const q = query.trim().toLowerCase();
    const filtered = q
      ? all.filter((r) => JSON.stringify(r).toLowerCase().includes(q))
      : all;
    return filtered.slice(-Math.max(1, limit)).reverse();
  }

  // ------------------------------------------------------------------ REM-Sleep Benchmark Capture

  listCapturedBenchmarks(): CapturedBenchmarkRecord[] {
    if (!fs.existsSync(this.capturedBenchmarksPath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.capturedBenchmarksPath, 'utf8')) as unknown;
      return Array.isArray(parsed) ? (parsed as CapturedBenchmarkRecord[]) : [];
    } catch {
      return [];
    }
  }

  captureBenchmark(scenario: Record<string, unknown>): { ok: true; savedId: string; totalCaptured: number } {
    const existing = this.listCapturedBenchmarks();
    const savedId = `rem_${randomUUID().slice(0, 10)}`;
    const record: CapturedBenchmarkRecord = {
      id: savedId,
      capturedAt: new Date().toISOString(),
      scenario,
    };
    const next = [...existing, record];
    const tmpPath = `${this.capturedBenchmarksPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, this.capturedBenchmarksPath);
    return { ok: true, savedId, totalCaptured: next.length };
  }

  /**
   * Run the nightly REM-sleep benchmark cycle against a suite file (e.g.
   * `~/.rufus/benchmarks/real-life.json`) and persist the report to disk.
   */
  async runRemSleep(opts: {
    fixturePath: string;
    provider: ModelProvider;
    useLlmJudge?: boolean;
    concurrency?: number;
  }): Promise<{ report: BenchmarkReport; morningSummary: string }> {
    if (!fs.existsSync(opts.fixturePath)) {
      throw new Error(`REM-sleep benchmark fixture not found: ${opts.fixturePath}`);
    }
    const suite = JSON.parse(fs.readFileSync(opts.fixturePath, 'utf8')) as BenchmarkSuite;

    // Include any valid captured scenarios that have full BenchmarkScenario shape
    const captured = this.listCapturedBenchmarks();
    const extraScenarios: BenchmarkScenario[] = [];
    for (const c of captured) {
      const sc = c.scenario as Partial<BenchmarkScenario>;
      if (sc && typeof sc.id === 'string' && sc.event && sc.expectations && sc.idealisticTarget) {
        if (!suite.scenarios.some((s) => s.id === sc.id)) {
          extraScenarios.push(sc as BenchmarkScenario);
        }
      }
    }

    const combinedSuite: BenchmarkSuite = {
      ...suite,
      scenarios: [...suite.scenarios, ...extraScenarios],
    };

    const report = await runJarvisBenchmark(combinedSuite, {
      provider: opts.provider,
      useLlmJudge: opts.useLlmJudge ?? true,
      concurrency: opts.concurrency ?? 3,
    });

    const tmpPath = `${this.lastRemReportPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    fs.renameSync(tmpPath, this.lastRemReportPath);

    const below95 = report.results.filter((r) => r.scores.overall < 95);
    const morningSummary =
      below95.length === 0
        ? `REM sleep complete: all ${report.scenarioCount} scenarios passed ≥95 (avg ${report.averages.overall}/100, $${report.totalCostUsd.toFixed(2)}).`
        : `REM sleep complete: avg ${report.averages.overall}/100 across ${report.scenarioCount} scenarios; ${below95.length} below 95 (${below95.map((r) => `${r.id}:${r.scores.overall}`).join(', ')}).`;

    return { report, morningSummary };
  }

  lastRemReport(): BenchmarkReport | undefined {
    if (!fs.existsSync(this.lastRemReportPath)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(this.lastRemReportPath, 'utf8')) as BenchmarkReport;
    } catch {
      return undefined;
    }
  }

  summary(): MindSummary {
    const last = this.lastRemReport();
    return {
      modules: this.listModules(),
      receiptCount: this.queryHistory('', 10_000).length,
      capturedBenchmarks: this.listCapturedBenchmarks().length,
      ...(last
        ? {
            lastRemSleep: {
              ranAt: last.ranAt,
              scenarioCount: last.scenarioCount,
              overall: last.averages.overall,
              totalCostUsd: last.totalCostUsd,
            },
          }
        : {}),
    };
  }

  /** Host tool bindings exposing `self.*` and `benchmark.capture` to synthesized `.rf` programs. */
  createSelfEnv(): Record<string, Record<string, (...args: unknown[]) => unknown>> {
    return {
      self: {
        code: (moduleName: unknown) => this.readCode(String(moduleName ?? '')),
        update_code: (moduleName: unknown, updatedSource: unknown) =>
          this.updateCode(String(moduleName ?? ''), String(updatedSource ?? '')),
        history: (query?: unknown) => this.queryHistory(String(query ?? '')),
      },
      benchmark: {
        capture: (scenario: unknown) =>
          this.captureBenchmark(
            scenario && typeof scenario === 'object'
              ? (scenario as Record<string, unknown>)
              : { note: String(scenario ?? '') },
          ),
      },
    };
  }
}
