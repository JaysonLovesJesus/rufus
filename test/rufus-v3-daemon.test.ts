import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  RufusRuntime,
  buildModule,
  type ModelAskRequest,
  type ModelProvider,
  type ModelVerifyRequest,
} from '../packages/lang/src/index';
import { RufusV3Daemon, type RufusV3DaemonOptions, type V3Sense } from '../packages/rufus-v3/src/daemon';
import type { RunOutcome } from '../packages/rufus-v3/src/engine';
import { V3Scheduler } from '../packages/rufus-v3/src/scheduler';
import type { V3Event } from '../packages/rufus-v3/src/store';

const BRAINS_DIR = path.resolve('packages/rufus-v3/brains');

const tempDirs: string[] = [];
const daemons: RufusV3Daemon[] = [];

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rufus-v3-daemon-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (daemons.length > 0) await daemons.pop()!.stop();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeProvider(handlers: {
  ask?: (req: ModelAskRequest) => unknown;
  verify?: (req: ModelVerifyRequest) => boolean;
}): ModelProvider {
  return {
    async ask(req) {
      return { output: handlers.ask ? handlers.ask(req) : 'Done.', costUsd: 0 };
    },
    async verify(req) {
      return { passed: handlers.verify ? handlers.verify(req) : false, costUsd: 0 };
    },
  };
}

/** Classifies everything as Noise, so rufus.rf just archives the event. */
const noiseProvider = () => makeProvider({ verify: (req) => req.specName === 'Noise' });

function makeDaemon(opts: Partial<RufusV3DaemonOptions> = {}) {
  const archived: string[] = [];
  const outcomes: RunOutcome[] = [];
  const errors: string[] = [];
  const daemon = new RufusV3Daemon({
    workspaceDir: makeTempWorkspace(),
    provider: noiseProvider(),
    port: 0,
    tickMs: 20,
    onArchive: (id) => {
      archived.push(id);
    },
    onOutcome: (outcome) => {
      outcomes.push(outcome);
    },
    onError: (_error, context) => {
      errors.push(context);
    },
    ...opts,
  });
  daemons.push(daemon);
  return { daemon, archived, outcomes, errors };
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function getJson(daemon: RufusV3Daemon, route: string) {
  const res = await fetch(`http://127.0.0.1:${daemon.port}${route}`);
  return { status: res.status, body: (await res.json()) as Record<string, any> };
}

describe('Rufus v3 modular brains', () => {
  function loadBrain(name: string, provider: ModelProvider) {
    const file = path.join(BRAINS_DIR, `${name}.rf`);
    const built = buildModule<Record<string, (...args: unknown[]) => Promise<unknown>>>(
      fs.readFileSync(file, 'utf8'),
      file,
    );
    expect(built.diagnostics).toEqual([]);
    return built.instantiate(new RufusRuntime({ provider, enableJit: false, enableCache: false }));
  }

  const event: V3Event = { id: 'evt_1', source: 'gmail', body: 'Flight moved to 6pm' };

  it.each(['bouncer', 'planner', 'speaker'])('compiles %s.rf with 0 errors', (name) => {
    loadBrain(name, makeProvider({}));
  });

  it.each([
    ['DirectOwner', 'direct_owner'],
    ['Urgent', 'urgent'],
    ['Noise', 'noise'],
    ['nothing', 'other'],
  ])('bouncer classifies a %s match as "%s"', async (spec, lane) => {
    const brain = loadBrain('bouncer', makeProvider({ verify: (req) => req.specName === spec }));
    expect(await brain.classify(event)).toBe(lane);
  });

  it('planner returns a repaired Plan, or null for malformed output', async () => {
    const plan = { summary: 'Note it', action: 'note', target: 'calendar', detail: '6pm' };
    const good = loadBrain('planner', makeProvider({ ask: () => '```json\n' + JSON.stringify(plan) + '\n```' }));
    expect(await good.plan_move(event, [], [])).toEqual(plan);

    const bad = loadBrain('planner', makeProvider({ ask: () => 'no idea' }));
    expect(await bad.plan_move(event, [], [])).toBeNull();
  });

  it('speaker rejects a reply over four sentences before asking a model to verify it', async () => {
    const drafts = ['One. Two. Three. Four. Five.', 'Your flight moved to 6pm.'];
    const verified: unknown[] = [];
    const brain = loadBrain(
      'speaker',
      makeProvider({
        ask: () => drafts.shift(),
        verify: (req) => {
          verified.push(String(req.draft));
          return true;
        },
      }),
    );

    expect(await brain.compose_reply('flight change', { ok: true })).toBe('Your flight moved to 6pm.');
    expect(verified).toEqual(['Your flight moved to 6pm.']);
  });
});

describe('V3Scheduler', () => {
  it('persists a one-shot timer and a recurring interval across restart', () => {
    const dir = makeTempWorkspace();
    const first = new V3Scheduler(dir);
    const timer = first.schedule({ kind: 'timer', label: 'call dentist', fireAt: 1_000, goalId: 'goal_1' });
    const interval = first.schedule({ kind: 'interval', label: 'check inbox', fireAt: 2_000, intervalMs: 500 });

    const second = new V3Scheduler(dir);
    expect(second.list()).toEqual([timer, interval]);
    expect(second.due(999)).toEqual([]);
    expect(second.due(1_000)).toEqual([timer]);
    expect(second.due(2_000)).toEqual([timer, interval]);

    expect(second.markFired(timer.id, 2_000)).toMatchObject({ id: timer.id, lastFiredAt: 2_000 });
    // Missed slots are skipped and the cadence stays anchored to the original time.
    expect(second.markFired(interval.id, 3_200)).toMatchObject({ fireAt: 3_500, lastFiredAt: 3_200 });

    const third = new V3Scheduler(dir);
    expect(third.list()).toEqual([{ ...interval, fireAt: 3_500, lastFiredAt: 3_200 }]);
    expect(third.cancel(interval.id)).toBe(true);
    expect(third.cancel(interval.id)).toBe(false);
    expect(new V3Scheduler(dir).list()).toEqual([]);
    expect(fs.readdirSync(dir)).toEqual(['watches.json']);
  });

  it('removes a one-shot job but reschedules a repeating one', () => {
    const scheduler = new V3Scheduler(makeTempWorkspace());
    const once = scheduler.schedule({ kind: 'job', label: 'export', fireAt: 100 });
    const repeating = scheduler.schedule({ kind: 'job', label: 'poll', fireAt: 100, intervalMs: 50 });

    scheduler.markFired(once.id, 100);
    scheduler.markFired(repeating.id, 100);

    expect(scheduler.list()).toMatchObject([{ id: repeating.id, fireAt: 150 }]);
    expect(scheduler.markFired('watch_missing')).toBeUndefined();
  });

  it('rejects invalid watches', () => {
    const scheduler = new V3Scheduler(makeTempWorkspace());
    expect(() => scheduler.schedule({ kind: 'interval', label: 'x', delayMs: 10 })).toThrow(/intervalMs/);
    expect(() => scheduler.schedule({ kind: 'interval', label: 'x', intervalMs: 0 })).toThrow(/positive/);
    expect(() => scheduler.schedule({ kind: 'timer', label: 'x' })).toThrow(/fireAt/);
    expect(() => scheduler.schedule({ kind: 'timer', label: 'x', delayMs: 1, intervalMs: 1 })).toThrow(/one-shot/);
    expect(() => scheduler.schedule({ kind: 'timer', label: ' ', delayMs: 1 })).toThrow(/label/);
    expect(scheduler.list()).toEqual([]);
  });

  it('refuses to overwrite a corrupt watch file', () => {
    const scheduler = new V3Scheduler(makeTempWorkspace());
    fs.writeFileSync(scheduler.watchesPath, '[{"id":', 'utf8');

    expect(() => scheduler.schedule({ kind: 'timer', label: 'x', delayMs: 1 })).toThrow(/Corrupt/);
    expect(fs.readFileSync(scheduler.watchesPath, 'utf8')).toBe('[{"id":');
  });
});

describe('RufusV3Daemon', () => {
  it('serves /health and /status on an ephemeral loopback port and stops cleanly', async () => {
    const { daemon, errors } = makeDaemon();
    daemon.engine.store.addGoal({ title: 'Ship v3', target: 'daemon' });
    const watch = daemon.scheduler.schedule({ kind: 'timer', label: 'later', delayMs: 3_600_000 });

    await daemon.start();
    await daemon.start(); // idempotent
    expect(daemon.port).toBeGreaterThan(0);
    expect(daemon.port).not.toBe(8787);

    const health = await getJson(daemon, '/health');
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ ok: true, version: 'v3', uptimeMs: expect.any(Number) });

    const status = await getJson(daemon, '/status');
    expect(status.status).toBe(200);
    expect(status.body).toEqual({ goals: 1, pending: 0, upcomingWatches: [watch], recentTraces: 0 });

    expect((await getJson(daemon, '/nope')).status).toBe(404);

    const port = daemon.port!;
    const foreignHostStatus = await new Promise<number | undefined>((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port, path: '/status', headers: { host: 'evil.example' } }, (res) => {
          res.resume();
          resolve(res.statusCode);
        })
        .on('error', reject);
    });
    expect(foreignHostStatus).toBe(403);

    await daemon.stop();
    await daemon.stop(); // idempotent
    expect(daemon.port).toBeUndefined();
    await expect(fetch(`http://127.0.0.1:${port}/health`)).rejects.toThrow();
    expect(errors).toEqual([]);
  });

  it('fires due watches into the engine once, removing timers and rescheduling intervals', async () => {
    const { daemon, archived, outcomes, errors } = makeDaemon();
    const past = Date.now() - 10;
    const timer = daemon.scheduler.schedule({ kind: 'timer', label: 'stretch', fireAt: past });
    const interval = daemon.scheduler.schedule({
      kind: 'interval',
      label: 'sweep',
      fireAt: past,
      intervalMs: 3_600_000,
    });

    await daemon.start();
    await waitFor(() => daemon.scheduler.due().length === 0);
    await daemon.stop();

    expect(archived).toEqual([`${timer.id}@${past}`, `${interval.id}@${past}`]);
    expect(outcomes.map((o) => o.status)).toEqual(['completed', 'completed']);
    expect(daemon.scheduler.list()).toMatchObject([{ id: interval.id, fireAt: past + 3_600_000 }]);
    expect(daemon.engine.store.recentEvents()[0]).toMatchObject({
      source: 'scheduler:timer',
      body: 'Scheduled timer is due: stretch',
    });
    expect(daemon.status().recentTraces).toBe(2);
    expect(errors).toEqual([]);
  });

  it('does not double-fire a watch when ticks overlap', async () => {
    const { daemon, archived } = makeDaemon();
    daemon.scheduler.schedule({ kind: 'timer', label: 'once', fireAt: Date.now() - 1 });

    await Promise.all([daemon.tick(), daemon.tick(), daemon.tick()]);
    await daemon.tick();

    expect(archived).toHaveLength(1);
  });

  it('keeps a watch whose run failed and retries it after a backoff', async () => {
    let healthy = false;
    const { daemon, archived, errors } = makeDaemon({
      retryBaseMs: 60_000,
      provider: makeProvider({
        verify: (req) => {
          if (!healthy) throw new Error('model offline');
          return req.specName === 'Noise';
        },
      }),
    });
    const watch = daemon.scheduler.schedule({ kind: 'timer', label: 'retry me', fireAt: Date.now() - 1 });

    await daemon.tick();
    healthy = true;
    await daemon.tick(); // still backing off
    expect(daemon.scheduler.get(watch.id)).toEqual(watch);
    expect(archived).toEqual([]);
    expect(errors).toHaveLength(1);

    await daemon.tick(Date.now() + 120_000);
    expect(archived).toHaveLength(1);
    expect(daemon.scheduler.list()).toEqual([]);
  });

  it('runs optional senses between start and stop', async () => {
    let emit: Parameters<V3Sense['start']>[0] | undefined;
    let stopped = false;
    const sense: V3Sense = {
      name: 'fake',
      start: (e) => {
        emit = e;
      },
      stop: () => {
        stopped = true;
      },
    };
    const { daemon, archived } = makeDaemon({ senses: [sense] });

    await daemon.start();
    await emit!({ id: 'sense_1', source: 'fake', body: 'promo' });
    expect(archived).toEqual(['sense_1']);

    await daemon.stop();
    expect(stopped).toBe(true);
    await expect(emit!({ id: 'sense_2', source: 'fake', body: 'late' })).rejects.toThrow(/not accepting/);
    expect(archived).toEqual(['sense_1']);
  });

  it('releases the port when a sense fails to start', async () => {
    const { daemon } = makeDaemon({
      senses: [
        {
          name: 'broken',
          start: () => {
            throw new Error('no credentials');
          },
          stop: () => {},
        },
      ],
    });

    await expect(daemon.start()).rejects.toThrow('no credentials');
    expect(daemon.port).toBeUndefined();
  });
});
