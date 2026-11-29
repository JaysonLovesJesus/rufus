import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ModelAskRequest,
  ModelAskResponse,
  ModelProvider,
  ModelVerifyRequest,
  ModelVerifyResponse,
} from '../packages/lang/src/index';
import type { BenchmarkSuite } from '../packages/rufus/src/benchmark';
import { REM_SLEEP_WATCH_LABEL, RufusV3Daemon } from '../packages/rufus/src/daemon';
import { RufusMind } from '../packages/rufus/src/mind';

class MockRemProvider implements ModelProvider {
  async ask(_req: ModelAskRequest): Promise<ModelAskResponse> {
    return {
      output: `fn run(event) {
        let msgs = gmail.recent("promo");
        for m in msgs { gmail.archive(m.id); }
        return msgs.length;
      }`,
      costUsd: 0.001,
    };
  }

  async verify(_req: ModelVerifyRequest): Promise<ModelVerifyResponse> {
    return { passed: true, reason: 'ok', costUsd: 0 };
  }
}

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('RufusMind (Self-Aware .rf Understanding + Receipt Ledger + REM Sleep)', () => {
  it('seeds default world/*.rf modules and compile-gates self-edits in sandbox mode', () => {
    const dir = makeTempDir('rufus-mind-');
    const mind = new RufusMind(dir);

    expect(mind.listModules()).toContain('world/trust.rf');
    expect(mind.listModules()).toContain('world/sabbath.rf');
    expect(mind.readCode('world/trust.rf')).toContain('act_and_report');

    // Rejects sandbox escape (`import` / `process`)
    const bad = mind.updateCode('world/trust.rf', 'import fs from "node:fs"; fn f() { return fs; }');
    expect(bad.ok).toBe(false);
    expect(bad.compiled).toBe(false);
    expect(bad.diagnostics?.length).toBeGreaterThan(0);

    // Rejects path traversal
    const traversal = mind.updateCode('../escape.rf', 'fn f() { return 1; }');
    expect(traversal.ok).toBe(false);

    // Accepts valid sandboxed `.rf` edit and persists atomically
    const good = mind.updateCode(
      'world/trip.rf',
      '```rf\nfn trip_policy() { return { returnDate: "2027-01-09" }; }\n```',
    );
    expect(good.ok).toBe(true);
    expect(good.compiled).toBe(true);
    expect(mind.readCode('world/trip.rf')).toContain('2027-01-09');
  });

  it('records and queries immutable receipts + captures REM-sleep benchmarks', () => {
    const dir = makeTempDir('rufus-receipts-');
    const mind = new RufusMind(dir);

    mind.recordReceipt({
      runId: 'run_1',
      tool: 'calendar.delete',
      effect: 'write',
      args: ['cal_ca817_old'],
      result: { ok: true },
      reason: 'Deleted stale duplicate XX3',
      trustLevel: 'act_and_report',
    });

    const hits = mind.queryHistory('cal_ca817_old');
    expect(hits).toHaveLength(1);
    expect(hits[0].tool).toBe('calendar.delete');
    expect(hits[0].trustLevel).toBe('act_and_report');

    const cap = mind.captureBenchmark({ id: 'rem_test', rule: 'archive redBus silently' });
    expect(cap.ok).toBe(true);
    expect(mind.listCapturedBenchmarks()).toHaveLength(1);
  });

  it('wires /mind endpoints and idempotent nightly REM-sleep scheduling into RufusV3Daemon', async () => {
    const dir = makeTempDir('rufus-daemon-mind-');
    const fixturePath = path.join(dir, 'fixture.json');
    const suite: BenchmarkSuite = {
      name: 'REM CI Suite',
      description: 'Offline REM sleep test',
      tools: [
        { name: 'gmail.recent', effect: 'read', params: 'query: String', returnType: 'Array', description: 'Read', trustLevel: 'read' },
        { name: 'gmail.archive', effect: 'write', params: 'messageId: String', returnType: 'Object', description: 'Archive', trustLevel: 'act_and_report' },
      ],
      scenarios: [
        {
          id: 'promo-1',
          title: 'Archive promo silently',
          category: 'Active Cleanup',
          event: { id: 'e1', source: 'gmail', kind: 'email', summary: 'promo', at: '2026-11-29T08:00:00Z' },
          worldContext: 'Archive promos silently.',
          toolData: {
            'gmail.recent': { defaultReturn: [{ id: 'p1', subject: '20% off', category: 'promotions' }] },
            'gmail.archive': { defaultReturn: { ok: true } },
          },
          idealisticTarget: 'Archives promo silently.',
          expectations: {
            requiredReads: ['gmail.recent'],
            requiredWrites: ['gmail.archive'],
            expectSilent: true,
          },
        },
      ],
    };
    fs.writeFileSync(fixturePath, JSON.stringify(suite));

    let completedSummary = '';
    const daemon = new RufusV3Daemon({
      workspaceDir: dir,
      provider: new MockRemProvider(),
      port: 0,
      tickMs: 60_000,
      remSleep: {
        enabled: true,
        hourLocal: 2,
        fixturePath,
        useLlmJudge: false,
        onComplete: (_report, summary) => {
          completedSummary = summary;
        },
      },
    });

    await daemon.start();
    try {
      // Nightly REM-sleep watch is scheduled once (idempotent)
      const remWatches = daemon.scheduler.list().filter((w) => w.label === REM_SLEEP_WATCH_LABEL);
      expect(remWatches).toHaveLength(1);

      // On-demand REM-sleep run executes benchmark & persists report
      const { report, morningSummary } = await daemon.runRemSleep();
      expect(report.scenarioCount).toBe(1);
      expect(report.averages.overall).toBeGreaterThanOrEqual(90);
      expect(completedSummary).toBe(morningSummary);

      // Loopback HTTP introspection endpoints work
      const base = `http://127.0.0.1:${daemon.port}`;
      const mindRes = await fetch(`${base}/mind`).then((r) => r.json() as Promise<Record<string, unknown>>);
      expect(mindRes.modules).toContain('world/trust.rf');
      expect(mindRes.lastRemSleep).toBeTruthy();

      const codeRes = await fetch(`${base}/mind/code?module=world/trust.rf`).then(
        (r) => r.json() as Promise<{ module: string; source: string }>,
      );
      expect(codeRes.source).toContain('trust_policy');
    } finally {
      await daemon.stop();
    }
  });
});
