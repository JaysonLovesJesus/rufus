import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildModule,
  type ModelAskRequest,
  type ModelProvider,
  type ModelVerifyRequest,
} from '../packages/lang/src/index';
import { RufusV3Engine, type PlanInput } from '../packages/rufus-v3/src/engine';
import type { V3Event } from '../packages/rufus-v3/src/store';

const RUFUS_RF_PATH = path.resolve('packages/rufus-v3/rufus.rf');
const RUFUS_RF_SOURCE = fs.readFileSync(RUFUS_RF_PATH, 'utf8');

const tempDirs: string[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rufus-v3-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeDeterministicProvider(handlers: {
  ask?: (req: ModelAskRequest, callIndex: number) => unknown;
  verify?: (
    req: ModelVerifyRequest,
    callIndex: number,
  ) => { passed: boolean; reason?: string; costUsd?: number };
}): ModelProvider & {
  askCalls: ModelAskRequest[];
  verifyCalls: ModelVerifyRequest[];
} {
  const askCalls: ModelAskRequest[] = [];
  const verifyCalls: ModelVerifyRequest[] = [];
  return {
    askCalls,
    verifyCalls,
    async ask(req: ModelAskRequest) {
      const idx = askCalls.length;
      askCalls.push(req);
      const output = handlers.ask ? handlers.ask(req, idx) : 'Done.';
      return { output, costUsd: 0.01 };
    },
    async verify(req: ModelVerifyRequest) {
      const idx = verifyCalls.length;
      verifyCalls.push(req);
      if (handlers.verify) {
        const res = handlers.verify(req, idx);
        return { passed: res.passed, reason: res.reason, costUsd: res.costUsd ?? 0.002 };
      }
      return { passed: true, costUsd: 0.002 };
    },
  };
}

describe('Rufus v3 (.rf Engine + Durable Store) End-to-End', () => {
  it('compiles rufus.rf with 0 errors', () => {
    const built = buildModule(RUFUS_RF_SOURCE, RUFUS_RF_PATH);
    const errors = built.diagnostics.filter((d) => d.severity === 'error');
    expect(errors).toEqual([]);
  });

  it('archives Noise events and never calls actions.execute or owner.send', async () => {
    const workspaceDir = makeTempWorkspace();
    const sent: string[] = [];
    const executed: PlanInput[] = [];
    const archived: string[] = [];

    const provider = makeDeterministicProvider({
      verify: (req) => ({ passed: req.specName === 'Noise' }),
    });

    const engine = new RufusV3Engine({
      workspaceDir,
      provider,
      onSend: (msg) => {
        sent.push(msg);
      },
      onExecute: (plan) => {
        executed.push(plan);
        return { ok: true };
      },
      onArchive: (id) => {
        archived.push(id);
      },
    });

    const noiseEvent: V3Event = {
      id: 'email_promo_42',
      source: 'gmail',
      from: 'deals@newsletter.example',
      subject: '50% off summer sale!',
      body: 'Unsubscribe anytime. Huge seasonal promo inside.',
    };

    const outcome = await engine.ingest(noiseEvent);
    expect(outcome.status).toBe('completed');
    if (outcome.status === 'completed') {
      expect(outcome.archivedIds).toEqual(['email_promo_42']);
      expect(outcome.executedPlans).toEqual([]);
      expect(outcome.sentMessages).toEqual([]);
    }
    expect(archived).toEqual(['email_promo_42']);
    expect(executed).toEqual([]);
    expect(sent).toEqual([]);
  });

  it('handles DirectFromOwner safe action with budgeted Session, $0 sentence-count where check, and grounded owner.send', async () => {
    const workspaceDir = makeTempWorkspace();
    const sent: string[] = [];
    const executed: PlanInput[] = [];

    let ownerReplyAttempt = 0;
    const provider = makeDeterministicProvider({
      ask: (req) => {
        if (req.expectedType === 'Plan') {
          return JSON.stringify({
            summary: 'Summarize Q4 goals status',
            action: 'summarize_goals',
            target: 'goals',
            detail: 'Review active Q4 milestones',
          });
        }
        if (req.expectedType === 'OwnerReply') {
          ownerReplyAttempt++;
          if (ownerReplyAttempt === 1) {
            // 5 sentences: should fail the $0 `where self.sentences() <= 4` check before LLM verify!
            return 'Sentence one. Sentence two. Sentence three. Sentence four. Sentence five.';
          }
          return 'I reviewed your Q4 goals and summarized the active milestones. Everything is on track.';
        }
        return 'ok';
      },
      verify: (req) => {
        if (req.specName === 'DirectFromOwner') return { passed: true };
        if (req.specName === 'RiskyAction') return { passed: false };
        if (req.specName === 'OwnerReply') return { passed: true };
        return { passed: false };
      },
    });

    const engine = new RufusV3Engine({
      workspaceDir,
      provider,
      onSend: (msg) => {
        sent.push(msg);
      },
      onExecute: (plan) => {
        executed.push(plan);
        return { summarized: 1 };
      },
    });

    engine.store.addGoal({ title: 'Ship Rufus v3', target: '2026-12-01' });

    const ownerEvent: V3Event = {
      id: 'cli_owner_1',
      source: 'owner:cli',
      from: 'owner',
      body: 'Give me a quick status on my Q4 goals.',
    };

    const outcome = await engine.ingest(ownerEvent);
    expect(outcome.status).toBe('completed');
    expect(ownerReplyAttempt).toBe(2);

    // The 5-sentence draft was rejected at $0 by `where self.sentences() <= 4`,
    // so provider.verify for OwnerReply was only called once (on the 2-sentence repair).
    const ownerReplyVerifies = provider.verifyCalls.filter((v) => v.specName === 'OwnerReply');
    expect(ownerReplyVerifies).toHaveLength(1);
    expect(String(ownerReplyVerifies[0].draft)).toContain('reviewed your Q4 goals');

    expect(executed).toHaveLength(1);
    expect(executed[0].action).toBe('summarize_goals');
    expect(sent).toEqual([
      'I reviewed your Q4 goals and summarized the active milestones. Everything is on track.',
    ]);
  });

  it('suspends ImportantEvent with RiskyAction durably to pending-human.json, survives new engine instance, executes once on approval', async () => {
    const workspaceDir = makeTempWorkspace();
    let executeCount = 0;
    const sent: string[] = [];

    const makeProvider = () =>
      makeDeterministicProvider({
        ask: (req) => {
          if (req.expectedType === 'Plan') {
            return JSON.stringify({
              summary: 'Rebook flight TK53 to Dec 28 19:15',
              action: 'rebook_flight',
              target: 'Turkish Airlines TK53',
              detail: 'Confirm $120 change fee and update calendar',
            });
          }
          return 'Rebooked TK53 to Dec 28 at 7:15 PM and confirmed your updated itinerary.';
        },
        verify: (req) => {
          if (req.specName === 'ImportantEvent') return { passed: true };
          if (req.specName === 'RiskyAction') return { passed: true };
          if (req.specName === 'OwnerReply') return { passed: true };
          return { passed: false };
        },
      });

    const engine1 = new RufusV3Engine({
      workspaceDir,
      provider: makeProvider(),
      onSend: (msg) => {
        sent.push(msg);
      },
      onExecute: (plan) => {
        executeCount++;
        return { confirmed: plan.target };
      },
    });

    const flightEvent: V3Event = {
      id: 'email_flight_99',
      source: 'gmail',
      from: 'schedule@turkishairlines.com',
      subject: 'Urgent: TK53 schedule change',
      body: 'Your flight TK53 moved to 2026-12-28 19:15. Confirm rebooking.',
    };

    const suspended = await engine1.ingest(flightEvent);
    expect(suspended.status).toBe('suspended');
    if (suspended.status !== 'suspended') throw new Error('Expected suspended outcome');

    expect(suspended.question).toContain('Rebook flight TK53 to Dec 28 19:15');
    expect(executeCount).toBe(0);
    expect(sent).toEqual([]);

    // Verify durable persistence on disk in pending-human.json
    const pendingPath = path.join(workspaceDir, 'pending-human.json');
    expect(fs.existsSync(pendingPath)).toBe(true);
    const pendingRaw = JSON.parse(fs.readFileSync(pendingPath, 'utf8')) as Record<string, unknown>;
    expect(pendingRaw[suspended.runId]).toBeDefined();

    // Instantiate a brand-new RufusV3Engine on the SAME workspaceDir (simulating process restart)
    const engine2 = new RufusV3Engine({
      workspaceDir,
      provider: makeProvider(),
      onSend: (msg) => {
        sent.push(msg);
      },
      onExecute: (plan) => {
        executeCount++;
        return { confirmed: plan.target };
      },
    });

    expect(engine2.store.listPending().map((p) => p.runId)).toContain(suspended.runId);

    const resumed = await engine2.answerHuman(suspended.runId, true);
    expect(resumed.status).toBe('completed');
    expect(executeCount).toBe(1);
    expect(sent).toEqual([
      'Rebooked TK53 to Dec 28 at 7:15 PM and confirmed your updated itinerary.',
    ]);
    expect(engine2.store.listPending()).toEqual([]);
  });

  it('skips actions.execute cleanly when declining answerHuman(runId, false) on a risky owner action', async () => {
    const workspaceDir = makeTempWorkspace();
    let executeCount = 0;
    const sent: string[] = [];

    const provider = makeDeterministicProvider({
      ask: (req) => {
        if (req.expectedType === 'Plan') {
          return JSON.stringify({
            summary: 'Email Alice to cancel Friday dinner',
            action: 'send_email',
            target: 'alice@example.com',
            detail: 'Tell Alice we need to reschedule Friday dinner',
          });
        }
        return 'Got it — I skipped emailing Alice as requested.';
      },
      verify: (req) => {
        if (req.specName === 'DirectFromOwner') return { passed: true };
        if (req.specName === 'RiskyAction') return { passed: true };
        if (req.specName === 'OwnerReply') return { passed: true };
        return { passed: false };
      },
    });

    const engine = new RufusV3Engine({
      workspaceDir,
      provider,
      onSend: (msg) => {
        sent.push(msg);
      },
      onExecute: () => {
        executeCount++;
        return { ok: true };
      },
    });

    const riskyOwnerEvent: V3Event = {
      id: 'cli_owner_risky_1',
      source: 'owner:cli',
      from: 'owner',
      body: 'Email Alice and cancel Friday dinner.',
    };

    const suspended = await engine.ingest(riskyOwnerEvent);
    expect(suspended.status).toBe('suspended');
    if (suspended.status !== 'suspended') throw new Error('Expected suspended outcome');
    expect(executeCount).toBe(0);

    const declined = await engine.answerHuman(suspended.runId, false);
    expect(declined.status).toBe('completed');
    expect(executeCount).toBe(0);
    expect(sent).toEqual(['Got it — I skipped emailing Alice as requested.']);
    expect(engine.store.listPending()).toEqual([]);
  });

  it('replays a recorded run in <20ms with totalCostUsd === 0', async () => {
    const workspaceDir = makeTempWorkspace();
    let liveSendCount = 0;
    let liveExecuteCount = 0;

    const provider = makeDeterministicProvider({
      ask: (req) => {
        if (req.expectedType === 'Plan') {
          return JSON.stringify({
            summary: 'Check calendar availability',
            action: 'check_calendar',
            target: 'tomorrow',
            detail: 'List open slots tomorrow afternoon',
          });
        }
        return 'You are free tomorrow from 2 PM to 4 PM.';
      },
      verify: (req) => {
        if (req.specName === 'DirectFromOwner') return { passed: true };
        if (req.specName === 'RiskyAction') return { passed: false };
        if (req.specName === 'OwnerReply') return { passed: true };
        return { passed: false };
      },
    });

    const engine = new RufusV3Engine({
      workspaceDir,
      provider,
      onSend: () => {
        liveSendCount++;
      },
      onExecute: () => {
        liveExecuteCount++;
        return { free: ['14:00-16:00'] };
      },
    });

    const live = await engine.ingest({
      id: 'cli_owner_cal_1',
      source: 'owner:cli',
      from: 'owner',
      body: 'Am I free tomorrow afternoon?',
    });
    expect(live.status).toBe('completed');
    expect(live.stats.totalCostUsd).toBeGreaterThan(0);
    expect(liveSendCount).toBe(1);
    expect(liveExecuteCount).toBe(1);

    const start = performance.now();
    const replayed = await engine.replay(live.runId);
    const elapsedMs = performance.now() - start;

    expect(replayed.status).toBe('completed');
    expect(replayed.stats.totalCostUsd).toBe(0);
    expect(elapsedMs).toBeLessThan(20);
    if (replayed.status === 'completed') {
      expect(replayed.sentMessages).toEqual(['You are free tomorrow from 2 PM to 4 PM.']);
      expect(replayed.executedPlans).toHaveLength(1);
    }
    // Replay runs in dryRun mode and must not re-fire live side-effect callbacks
    expect(liveSendCount).toBe(1);
    expect(liveExecuteCount).toBe(1);
  });
});
