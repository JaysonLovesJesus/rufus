import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BudgetExceededError,
  HumanSuspendError,
  MemoryCheckpointStore,
  ReplayModelProvider,
  RufusRuntime,
  VerifyFailError,
  buildModule,
  formatDiagnostic,
  runEval,
  type ModelAskRequest,
  type ModelProvider,
  type ModelVerifyRequest,
} from '../packages/lang/src/index';

const FLIGHT_RF = fs.readFileSync(path.resolve('packages/lang/examples/flight_agent.rf'), 'utf8');
const PR_FIXER_RF = fs.readFileSync(path.resolve('packages/lang/examples/pr_fixer.rf'), 'utf8');

function makeMockProvider(handlers: {
  ask?: (req: ModelAskRequest) => unknown;
  verify?: (req: ModelVerifyRequest) => { passed: boolean; reason?: string; costUsd?: number };
}): ModelProvider & { askCalls: number; verifyCalls: number } {
  const provider = {
    askCalls: 0,
    verifyCalls: 0,
    async ask(req: ModelAskRequest) {
      provider.askCalls++;
      const output = handlers.ask ? handlers.ask(req) : 'ok';
      return { output, costUsd: 0.01 };
    },
    async verify(req: ModelVerifyRequest) {
      provider.verifyCalls++;
      if (handlers.verify) {
        const res = handlers.verify(req);
        return { passed: res.passed, reason: res.reason, costUsd: res.costUsd ?? 0.002 };
      }
      return { passed: true, costUsd: 0.002 };
    },
  };
  return provider;
}

describe('packages/lang (.rf) — All 7 Pillars End-to-End', () => {
  it('compiles both real .rf example programs with 0 errors', () => {
    const f = buildModule(FLIGHT_RF, 'flight_agent.rf');
    expect(f.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
    const p = buildModule(PR_FIXER_RF, 'pr_fixer.rf');
    expect(p.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });

  it('Pillar 1 & 2: durable execution suspends on ask human, resumes cleanly, and never double-executes write tools', async () => {
    const built = buildModule<{ on_email: (email: unknown) => Promise<void> }>(FLIGHT_RF, 'flight_agent.rf');
    const checkpoints = new MemoryCheckpointStore();
    const provider = makeMockProvider({
      ask: (req) => {
        if (req.expectedType === 'Flight') {
          // Pillar 6: return markdown-fenced JSON with an extra key to prove automatic shape repair!
          return '```json\n{"code":"TK53","depart":"2026-12-28 19:15","arrive":"2027-01-09 05:00","extra":"ignored"}\n```';
        }
        return 'Moved TK53 on your calendar to Dec 28 at 7:15 PM.';
      },
      verify: (req) => ({ passed: req.specName === 'FlightChange' || req.specName === 'ConciseReply' }),
    });

    let calendarUpdates = 0;
    const sentMessages: string[] = [];
    const env = {
      calendar: {
        find: (code: string) => ({ id: 'evt_1', code, depart: '2026-12-28 18:00' }),
        update: (_existing: unknown, flight: { code: string }) => {
          calendarUpdates++;
          return { ok: true, value: { updated: flight.code } };
        },
      },
      telegram: { send: (msg: string) => sentMessages.push(msg) },
      gmail: { archive: () => {} },
    };

    const email = { id: 'e1', subject: 'Turkish Airlines TK53 schedule change', body: 'New depart 19:15' };

    // Run 1: suspends at `ask human`
    const rt1 = new RufusRuntime({ runId: 'run_flight_1', provider, checkpoints });
    const mod1 = built.instantiate(rt1, env);
    let suspended: HumanSuspendError | undefined;
    try {
      await mod1.on_email(email);
    } catch (err) {
      if (err instanceof HumanSuspendError) suspended = err;
      else throw err;
    }
    expect(suspended).toBeInstanceOf(HumanSuspendError);
    expect(suspended!.question).toContain('Move TK53 on your calendar to 2026-12-28 19:15?');
    expect(calendarUpdates).toBe(0);

    // Provide human answer and resume on a fresh Runtime sharing the same durable checkpoint store
    await rt1.provideHumanAnswer('run_flight_1', suspended!.stepId, true);
    const rt2 = new RufusRuntime({ runId: 'run_flight_1', provider, checkpoints });
    const mod2 = built.instantiate(rt2, env);
    await mod2.on_email(email);

    expect(calendarUpdates).toBe(1);
    expect(sentMessages).toEqual(['Moved TK53 on your calendar to Dec 28 at 7:15 PM.']);

    // Pillar 2: re-running after completion MUST NOT double-execute calendar.update or telegram.send!
    const rt3 = new RufusRuntime({ runId: 'run_flight_1', provider, checkpoints });
    const mod3 = built.instantiate(rt3, env);
    await mod3.on_email(email);
    expect(calendarUpdates).toBe(1);
    expect(sentMessages).toHaveLength(1);
  });

  it('Pillar 3: enforces hard cost and turn budgets with BudgetExceededError', async () => {
    const src = `
      fn loop_work() {
        let a = ask fast "step 1";
        let b = ask fast "step 2";
        return b;
      }
    `;
    const built = buildModule<{ loop_work: () => Promise<string> }>(src, 'budget.rf');
    const provider = makeMockProvider({ ask: () => 'hello' });
    const rt = new RufusRuntime({ runId: 'run_budget', provider, budget: { maxTurns: 1 } });
    const mod = built.instantiate(rt);
    await expect(mod.loop_work()).rejects.toThrow(BudgetExceededError);
  });

  it('Pillar 4: records uniform traces, replays at $0 via ReplayModelProvider, and runs dataset evals', async () => {
    const src = `
      spec Urgent = time-sensitive travel or billing issue;
      fn triage(msg: str) -> str {
        if msg is Urgent { return "urgent"; }
        return "normal";
      }
    `;
    const built = buildModule<{ triage: (m: string) => Promise<string> }>(src, 'triage.rf');
    const provider = makeMockProvider({
      verify: (req) => ({ passed: String(req.draft).toLowerCase().includes('flight') || String(req.draft).toLowerCase().includes('invoice') }),
    });

    // Live run records trace
    const liveRt = new RufusRuntime({ runId: 'live_1', provider });
    const liveMod = built.instantiate(liveRt);
    expect(await liveMod.triage('Flight TK53 delayed')).toBe('urgent');
    expect(liveRt.trace.length).toBeGreaterThan(0);

    // $0 Replay run using recorded trace
    const replayProvider = new ReplayModelProvider(liveRt.trace);
    const replayRt = new RufusRuntime({ runId: 'replay_1', provider: replayProvider });
    const replayMod = built.instantiate(replayRt);
    expect(await replayMod.triage('Flight TK53 delayed')).toBe('urgent');
    expect(replayRt.stats().totalCostUsd).toBe(0);

    // First-class eval runner across dataset
    const evalRes = await runEval({
      name: 'triage-accuracy',
      minPassRate: 0.8,
      dataset: [
        { input: 'Flight TK53 delayed', expected: 'urgent' },
        { input: 'Invoice overdue today', expected: 'urgent' },
        { input: 'Weekly newsletter', expected: 'normal' },
        { input: 'Sale on shoes', expected: 'normal' },
      ],
      run: async (input) => {
        const rt = new RufusRuntime({ runId: `eval_${input}`, provider });
        const mod = built.instantiate(rt);
        return await mod.triage(input);
      },
    });
    expect(evalRes.metThreshold).toBe(true);
    expect(evalRes.passRate).toBe(1);
  });

  it('Pillar 5 & 6: emits Rust-grade diagnostics for typos (E001), unknown specs (E002), and non-serializable values across ask human (E005)', () => {
    const badSrc = `
      fn broken(email: Email) {
        let s: Stream = gmail.stream();
        let x = ask fast "read {emial}";
        if x is NonExistentSpec {
          ask human "Hold open stream {s}?";
        }
      }
    `;
    const built = buildModule(badSrc, 'bad.rf');
    const codes = built.diagnostics.map((d) => d.code);
    expect(codes).toContain('E001');
    expect(codes).toContain('E002');
    expect(codes).toContain('E005');

    const e001 = built.diagnostics.find((d) => d.code === 'E001')!;
    expect(formatDiagnostic(e001)).toContain("did you mean 'email'?");
  });

  it('Pillar 6: enforces $0 where-first spec checks before invoking semantic verifier', async () => {
    const src = `
      spec Short = concise reply where self.len() <= 20;
      fn say_hi() -> str {
        let msg: Short = ask fast "say hi";
        return msg;
      }
    `;
    const built = buildModule<{ say_hi: () => Promise<string> }>(src, 'where.rf');
    const provider = makeMockProvider({
      ask: () => 'This sentence is definitely way longer than twenty characters.',
    });
    const rt = new RufusRuntime({ runId: 'where_1', provider, defaultMaxRetries: 0 });
    const mod = built.instantiate(rt);
    await expect(mod.say_hi()).rejects.toThrow(VerifyFailError);
    // Semantic verifier was NEVER called because the $0 `where` check caught it first!
    expect(provider.verifyCalls).toBe(0);
  });

  it('Pillar 7: SemanticCache memoizes identical asks at $0 and MeaningJIT distills hot specs locally', async () => {
    const src = `
      spec Promo = marketing newsletter or discount promo;
      fn check_promo(text: str) -> bool {
        return text is Promo;
      }
      fn summarize(doc: str) -> str {
        return ask fast "summarize {doc}";
      }
    `;
    const built = buildModule<{ check_promo: (t: string) => Promise<boolean>; summarize: (d: string) => Promise<string> }>(src, 'jit.rf');
    const provider = makeMockProvider({
      ask: () => 'Short summary.',
      verify: (req) => ({ passed: /discount|promo|sale|newsletter/i.test(String(req.draft)) }),
    });
    const rt = new RufusRuntime({ runId: 'jit_1', provider });
    const mod = built.instantiate(rt);

    // Semantic cache: 2nd identical ask is a $0 cache hit
    await mod.summarize('hello world');
    await mod.summarize('hello world');
    expect(provider.askCalls).toBe(1);
    expect(rt.stats().cacheHits).toBeGreaterThanOrEqual(1);

    // Meaning JIT: train with positive + negative examples, then verify local JIT hit
    const samples = [
      'Big discount promo sale today',
      'Weekly newsletter discount offer',
      'Flash promo sale 50% off',
      'Flight TK53 departs tomorrow',
      'Dinner with family at 6pm',
      'Dentist appointment confirmed',
    ];
    for (const s of samples) await mod.check_promo(s);
    const verifyCallsBefore = provider.verifyCalls;
    const jitResult = await mod.check_promo('Big discount promo sale newsletter');
    expect(jitResult).toBe(true);
    expect(rt.stats().jitHits).toBeGreaterThanOrEqual(1);
    expect(provider.verifyCalls).toBe(verifyCallsBefore); // $0 local JIT hit!
  });

  it('runs the multi-turn Session retry loop in pr_fixer.rf end-to-end', async () => {
    const built = buildModule<{ fix_pr: (pr: unknown) => Promise<void> }>(PR_FIXER_RF, 'pr_fixer.rf');
    let attempt = 0;
    const provider = makeMockProvider({
      ask: (req) => {
        if (req.expectedType === 'Patch') {
          attempt++;
          return JSON.stringify({ file: 'src/math.ts', find: 'a - b', replace: 'a + b', summary: `fix attempt ${attempt}` });
        }
        return 'Fixed addition bug in src/math.ts:12; all tests now pass.';
      },
      verify: (req) => ({ passed: req.specName === 'HelpfulReview' }), // RiskyChange -> false, HelpfulReview -> true
    });

    let testRuns = 0;
    const comments: string[] = [];
    const env = {
      github: {
        ci_logs: () => 'FAIL src/math.test.ts: expected 4 got 0',
        diff: () => 'return a - b;',
        comment: (_id: string, body: string) => comments.push(body),
      },
      repo: {
        read: () => 'export const add = (a, b) => a - b;',
        search: () => ['src/math.ts'],
        apply: (p: { file: string }) => ({ applied: p.file }),
        run_tests: () => {
          testRuns++;
          return { ok: testRuns >= 2, output: testRuns >= 2 ? '10 passed' : '1 failed' };
        },
      },
    };

    const rt = new RufusRuntime({ runId: 'pr_1', provider });
    const mod = built.instantiate(rt, env);
    await mod.fix_pr({ id: '42' });

    expect(attempt).toBe(2);
    expect(testRuns).toBe(2);
    expect(comments).toEqual(['Fixed addition bug in src/math.ts:12; all tests now pass.']);
  });
});
