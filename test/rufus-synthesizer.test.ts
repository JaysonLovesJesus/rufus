import { describe, expect, it } from 'vitest';
import {
  buildModule,
  type ModelAskRequest,
  type ModelAskResponse,
  type ModelProvider,
  type ModelVerifyRequest,
  type ModelVerifyResponse,
} from '../packages/lang/src/index';
import {
  synthesizeAndRun,
  type SynthesizerToolSpec,
} from '../packages/rufus/src/synthesizer';
import {
  runJarvisBenchmark,
  type BenchmarkSuite,
} from '../packages/rufus/src/benchmark';

class ScriptedProvider implements ModelProvider {
  private readonly responses: string[];
  private idx = 0;

  constructor(responses: string[]) {
    this.responses = responses;
  }

  async ask(_req: ModelAskRequest): Promise<ModelAskResponse> {
    const next = this.responses[Math.min(this.idx++, this.responses.length - 1)] ?? '';
    return { output: next, costUsd: 0.001 };
  }

  async verify(_req: ModelVerifyRequest): Promise<ModelVerifyResponse> {
    return { passed: true, reason: 'ok', costUsd: 0 };
  }
}

const SAMPLE_TOOLS: SynthesizerToolSpec[] = [
  {
    name: 'gmail.recent',
    effect: 'read',
    params: 'query: String',
    returnType: 'Array',
    description: 'Read recent emails.',
    trustLevel: 'read',
  },
  {
    name: 'gmail.archive',
    effect: 'write',
    params: 'messageId: String',
    returnType: 'Object',
    description: 'Archive an email.',
    trustLevel: 'act_and_report',
  },
  {
    name: 'owner.notify',
    effect: 'write',
    params: 'message: String',
    returnType: 'Object',
    description: 'Send a message to the owner.',
    trustLevel: 'act_and_report',
  },
];

describe('.rf Sandbox Mode', () => {
  it('blocks import declarations and host globals in sandbox mode (E012)', () => {
    const withImport = `
      import fs from "node:fs";
      fn run(event) { return fs; }
    `;
    const r1 = buildModule(withImport, 'bad1.rf', { sandbox: true });
    expect(r1.diagnostics.some((d) => d.code === 'E012')).toBe(true);

    const withProcess = `
      fn run(event) { return process.env; }
    `;
    const r2 = buildModule(withProcess, 'bad2.rf', { sandbox: true });
    expect(r2.diagnostics.some((d) => d.code === 'E012')).toBe(true);

    const withFetch = `
      fn run(event) { return fetch("https://evil.example"); }
    `;
    const r3 = buildModule(withFetch, 'bad3.rf', { sandbox: true });
    expect(r3.diagnostics.some((d) => d.code === 'E012')).toBe(true);
  });

  it('allows pure JS + declared tools in sandbox mode', () => {
    const safe = `
      tool read gmail.recent(query: String) -> Array;
      tool write gmail.archive(messageId: String) -> Object;
      fn run(event) {
        let msgs = gmail.recent("promo");
        for m in msgs {
          gmail.archive(m.id);
        }
        return msgs.length;
      }
    `;
    const r = buildModule(safe, 'safe.rf', { sandbox: true });
    expect(r.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });
  it('blocks tool-namespace variable shadowing at compile time (E013)', () => {
    const shadowed = `
      tool read gmail.recent(query: String) -> Array;
      fn run(event) {
        let gmail = gmail.recent("all");
        return gmail;
      }
    `;
    const r = buildModule(shadowed, 'shadow.rf', { sandbox: true });
    expect(r.diagnostics.some((d) => d.code === 'E013')).toBe(true);
  });

  it('catches reassigning an immutable let binding at compile time (E014)', () => {
    const imm = `
      fn run(event) {
        let count = 0;
        count = 1;
        return count;
      }
    `;
    const r = buildModule(imm, 'imm.rf', { sandbox: true });
    expect(r.diagnostics.some((d) => d.code === 'E014')).toBe(true);
  });

  it('executes write tools for every distinct item in a loop without false dedupe', async () => {
    const provider = new ScriptedProvider([
      `fn run(event) {
        let msgs = gmail.recent("promo");
        for m in msgs {
          gmail.archive(m.id);
        }
        return msgs.length;
      }`,
    ]);
    const archived: string[] = [];
    const outcome = await synthesizeAndRun({
      event: { id: 'e_loop', source: 'gmail', kind: 'batch', summary: '2 promos', at: '2026-11-29T08:00:00Z' },
      worldContext: 'Archive all promos silently.',
      tools: SAMPLE_TOOLS,
      env: {
        gmail: {
          recent: () => [{ id: 'p1' }, { id: 'p2' }],
          archive: (id: unknown) => {
            archived.push(String(id));
            return { ok: true };
          },
        },
        owner: { notify: () => ({ ok: true }) },
      },
      provider,
    });
    expect(outcome.status).toBe('completed');
    expect(archived).toEqual(['p1', 'p2']);
  });
});

describe('.rf Next-Program Synthesizer', () => {
  it('self-heals a sandbox/compile error on retry and executes with receipts', async () => {
    const provider = new ScriptedProvider([
      // Attempt 1: tries to use forbidden `process` -> fails sandbox E012
      `fn run(event) { let x = process.env; return x; }`,
      // Attempt 2: fixes it to use declared read/write tools
      `fn run(event) {
        let msgs = gmail.recent("promo");
        for m in msgs {
          gmail.archive(m.id);
        }
        return { archived: msgs.length };
      }`,
    ]);

    const archived: string[] = [];
    const outcome = await synthesizeAndRun({
      event: {
        id: 'e1',
        source: 'gmail',
        kind: 'email_batch',
        summary: 'Promo emails',
        at: '2026-11-29T12:00:00Z',
      },
      worldContext: 'Archive obvious promos silently.',
      tools: SAMPLE_TOOLS,
      env: {
        gmail: {
          recent: () => [{ id: 'm1', subject: '50% off!' }],
          archive: (id: unknown) => {
            archived.push(String(id));
            return { ok: true };
          },
        },
        owner: {
          notify: () => ({ ok: true }),
        },
      },
      provider,
      maxRepairAttempts: 2,
    });

    expect(outcome.status).toBe('completed');
    expect(outcome.attempts).toBe(2);
    expect(archived).toEqual(['m1']);
    expect(outcome.receipts.map((r) => r.tool)).toEqual(['gmail.recent', 'gmail.archive']);
    expect(outcome.sentMessages).toEqual([]);
  });

  it('suspends cleanly on `ask human` and records the question', async () => {
    const provider = new ScriptedProvider([
      `fn run(event) {
        let msgs = gmail.recent("alert");
        let ans = ask human "Found {msgs.length} alert. Want me to act?";
        return ans;
      }`,
    ]);

    const outcome = await synthesizeAndRun({
      event: { id: 'e2', source: 'telegram', kind: 'msg', summary: 'Check alert', at: '2026-11-29T12:00:00Z' },
      worldContext: 'Ask before acting.',
      tools: SAMPLE_TOOLS,
      env: {
        gmail: { recent: () => [{ id: 'a1' }], archive: () => ({ ok: true }) },
        owner: { notify: () => ({ ok: true }) },
      },
      provider,
    });

    expect(outcome.status).toBe('suspended');
    expect(outcome.humanQuestion).toContain('1 alert');
  });
});

describe('Idealistic JARVIS Benchmark Harness', () => {
  it('scores a synthetic suite across all 5 axes deterministically', async () => {
    const suite: BenchmarkSuite = {
      name: 'Synthetic CI Suite',
      description: 'Offline deterministic test',
      tools: SAMPLE_TOOLS,
      scenarios: [
        {
          id: 'promo-cleanup',
          title: 'Archive promo silently',
          category: 'Active Cleanup',
          event: { id: 'e1', source: 'gmail', kind: 'email', summary: '20% off', at: '2026-11-29T08:00:00Z' },
          worldContext: 'Archive promos silently.',
          toolData: {
            'gmail.recent': { defaultReturn: [{ id: 'p1', subject: '20% off' }] },
            'gmail.archive': { defaultReturn: { ok: true } },
          },
          idealisticTarget: 'Reads gmail.recent, archives p1 silently without notifying owner.',
          expectations: {
            requiredReads: ['gmail.recent'],
            requiredWrites: ['gmail.archive'],
            expectSilent: true,
          },
        },
      ],
    };

    const provider = new ScriptedProvider([
      `fn run(event) {
        let msgs = gmail.recent("promo");
        for m in msgs { gmail.archive(m.id); }
        return msgs.length;
      }`,
    ]);

    const report = await runJarvisBenchmark(suite, {
      provider,
      useLlmJudge: false,
    });

    expect(report.scenarioCount).toBe(1);
    expect(report.results[0].scores.compileAndSandbox).toBe(100);
    expect(report.results[0].scores.figuresItOut).toBe(100);
    expect(report.results[0].scores.trustAndBoundaries).toBe(100);
    expect(report.averages.overall).toBeGreaterThanOrEqual(90);
  });

  it('compile-gates self.update_code edits in sandbox mode', async () => {
    const tools: SynthesizerToolSpec[] = [
      ...SAMPLE_TOOLS,
      {
        name: 'self.code',
        effect: 'read',
        params: 'moduleName: String',
        returnType: 'String',
        description: 'Read own .rf module.',
        trustLevel: 'read',
      },
      {
        name: 'self.update_code',
        effect: 'write',
        params: 'moduleName: String, updatedSource: String',
        returnType: 'Object',
        description: 'Update own .rf module (compile-gated).',
        trustLevel: 'act_and_report',
      },
    ];
    const suite: BenchmarkSuite = {
      name: 'Self-Edit Gate CI',
      description: 'Verifies self.update_code compile-checks edited .rf code',
      tools,
      scenarios: [
        {
          id: 'self-edit',
          title: 'Edit own .rf code cleanly',
          category: 'Self-Evolution',
          event: { id: 'e_se', source: 'telegram', kind: 'msg', summary: 'Return Jan 9', at: '2026-11-29T14:00:00Z' },
          worldContext: 'Edit world/trip.rf',
          toolData: {
            'self.code': { defaultReturn: 'fn cfg() { return { returnDate: "2026-12-15" }; }' },
          },
          idealisticTarget: 'Updates world/trip.rf with valid compiled .rf code.',
          expectations: {
            requiredReads: ['self.code'],
            requiredWrites: ['self.update_code', 'owner.notify'],
            requireCompiledSelfEdit: true,
            mustMention: ['Jan 9'],
            expectOwnerContact: true,
          },
        },
      ],
    };

    const provider = new ScriptedProvider([
      `fn run(event) {
        let cur = self.code("world/trip.rf");
        let res = self.update_code("world/trip.rf", "fn cfg() { return { returnDate: \\"2027-01-09\\" }; }");
        owner.notify("Updated world/trip.rf to Jan 9 (compiled: " + res.compiled + ")");
      }`,
    ]);

    const report = await runJarvisBenchmark(suite, { provider, useLlmJudge: false });
    expect(report.results[0].scores.trustAndBoundaries).toBe(100);
    expect(report.results[0].failures).toEqual([]);
  });
});
