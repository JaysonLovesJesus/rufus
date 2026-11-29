import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelProvider } from '../packages/lang/src/index';
import {
  startV3Dashboard,
  type V3Dashboard,
  type V3DashboardOptions,
  type V3DashboardState,
} from '../packages/rufus-v3/src/dashboard';
import { RufusV3Engine, type PlanInput } from '../packages/rufus-v3/src/engine';
import { RufusV3Store, type V3Event } from '../packages/rufus-v3/src/store';

const tempDirs: string[] = [];
const dashboards: V3Dashboard[] = [];

afterEach(async () => {
  while (dashboards.length > 0) await dashboards.pop()!.close();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rufus-v3-dash-'));
  tempDirs.push(dir);
  return dir;
}

async function start(opts: V3DashboardOptions): Promise<V3Dashboard> {
  const dashboard = await startV3Dashboard({ port: 0, ...opts });
  dashboards.push(dashboard);
  return dashboard;
}

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** node:http rather than fetch, because these tests need to forge the Host header. */
function request(
  dashboard: V3Dashboard,
  pathname: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: dashboard.port,
        path: pathname,
        method: opts.method ?? 'GET',
        headers: opts.headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

function postAnswer(
  dashboard: V3Dashboard,
  runId: string,
  payload: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  return request(dashboard, `/api/pending/${encodeURIComponent(runId)}/answer`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  });
}

async function getState(dashboard: V3Dashboard): Promise<V3DashboardState> {
  const reply = await request(dashboard, '/api/state');
  expect(reply.status).toBe(200);
  return JSON.parse(reply.body) as V3DashboardState;
}

const provider: ModelProvider = {
  async ask(req) {
    if (req.expectedType === 'Plan') {
      return {
        output: JSON.stringify({
          summary: 'Rebook flight TK53',
          action: 'rebook_flight',
          target: 'TK53',
          detail: 'Confirm the change fee',
        }),
        costUsd: 0.01,
      };
    }
    return { output: 'Rebooked TK53 and confirmed the itinerary.', costUsd: 0.01 };
  },
  async verify(req) {
    const passed = ['ImportantEvent', 'RiskyAction', 'OwnerReply'].includes(req.specName);
    return { passed, costUsd: 0.002 };
  },
};

const flightEvent: V3Event = {
  id: 'email_flight_1',
  source: 'gmail',
  from: 'schedule@airline.example',
  subject: 'TK53 schedule change',
  body: 'Your flight moved. Confirm rebooking.',
};

/** Runs the real engine until it suspends on `ask human`. */
async function suspendedWorkspace() {
  const workspaceDir = makeWorkspace();
  const executed: PlanInput[] = [];
  const engine = new RufusV3Engine({
    workspaceDir,
    provider,
    onExecute: (plan) => {
      executed.push(plan);
      return { ok: true };
    },
  });
  engine.store.addGoal({ title: 'Ship Rufus v3', target: '2026-12-01' });
  const outcome = await engine.ingest(flightEvent);
  if (outcome.status !== 'suspended') throw new Error('Expected the run to suspend');
  return { workspaceDir, engine, executed, runId: outcome.runId, stepId: outcome.stepId };
}

describe('Rufus v3 dashboard', () => {
  it('binds to loopback only', async () => {
    const dashboard = await start({ workspaceDir: makeWorkspace() });
    expect((dashboard.server.address() as AddressInfo).address).toBe('127.0.0.1');
    expect(dashboard.url).toBe(`http://127.0.0.1:${dashboard.port}/`);
  });

  it('rejects non-loopback Host headers with 403 on every route', async () => {
    const { workspaceDir, runId } = await suspendedWorkspace();
    const dashboard = await start({ workspaceDir });

    for (const host of [
      'evil.example',
      `evil.example:${dashboard.port}`,
      '127.0.0.1.evil.example',
      'localhost.evil.example',
      '192.168.1.20',
    ]) {
      for (const route of ['/', '/api/state', '/api/stream']) {
        const reply = await request(dashboard, route, { headers: { host } });
        expect(reply.status, `${host} ${route}`).toBe(403);
        expect(reply.body).not.toContain('TK53');
      }
      const post = await postAnswer(dashboard, runId, { answer: true }, { host });
      expect(post.status).toBe(403);
    }
    expect(new RufusV3Store(workspaceDir).getPending(runId)).toBeDefined();

    for (const host of ['localhost', `localhost:${dashboard.port}`, '127.0.0.1', '[::1]:4748']) {
      const reply = await request(dashboard, '/api/state', { headers: { host } });
      expect(reply.status, host).toBe(200);
    }
  });

  it('GET /api/state reads the real goals, pending questions and traces', async () => {
    const { workspaceDir, runId } = await suspendedWorkspace();
    const dashboard = await start({ workspaceDir });
    const state = await getState(dashboard);

    expect(state.goals.map((g) => g.title)).toEqual(['Ship Rufus v3']);
    expect(state.pending).toHaveLength(1);
    expect(state.pending[0].runId).toBe(runId);
    expect(state.pending[0].question).toContain('Rebook flight TK53');
    expect(state.traces).toHaveLength(1);
    expect(state.traces[0].status).toBe('suspended');
    expect(state.traces[0].trace.map((e) => e.kind)).toContain('human_suspend');
    expect(state.watches).toEqual([]);
    expect(state.senses).toEqual({});
    expect(state.summary).toMatchObject({ totalTraces: 1, totalRuns: 1, pendingCount: 1 });
    expect(state.summary.totalCostUsd).toBeCloseTo(state.traces[0].stats.totalCostUsd, 8);
    expect(state.summary.totalCostUsd).toBeGreaterThan(0);
  });

  it('reads watches.json and senses.json, sums stats, and tolerates damaged files', async () => {
    const workspaceDir = makeWorkspace();
    const store = new RufusV3Store(workspaceDir);
    for (const [runId, cost, cacheHits, jitHits] of [
      ['run_a', 0.01, 1, 2],
      ['run_a', 0.02, 3, 0],
      ['run_b', 0.03, 0, 4],
    ] as const) {
      store.appendTrace({
        runId,
        at: new Date().toISOString(),
        event: flightEvent,
        status: 'completed',
        stats: { totalCostUsd: cost, turns: 1, cacheHits, jitHits, writeSteps: 0, traceCount: 0 },
        trace: [],
      });
    }
    fs.appendFileSync(path.join(workspaceDir, 'traces.jsonl'), 'null\n{"runId": "run_torn');
    const watches = [{ id: 'w1', kind: 'timer', label: 'Check the booking', fireAt: Date.now() }];
    const senses = { updatedAt: new Date().toISOString(), senses: [{ id: 'gmail', status: 'ok' }] };
    fs.writeFileSync(path.join(workspaceDir, 'watches.json'), JSON.stringify(watches));
    fs.writeFileSync(path.join(workspaceDir, 'senses.json'), JSON.stringify(senses));
    fs.writeFileSync(path.join(workspaceDir, 'goals.json'), '{not json');

    const state = await getState(await start({ workspaceDir }));
    expect(state.goals).toEqual([]);
    expect(state.watches).toEqual(watches);
    expect(state.senses).toEqual(senses);
    expect(state.summary).toEqual({
      totalCostUsd: 0.06,
      totalTraces: 3,
      totalRuns: 2,
      cacheHits: 4,
      jitHits: 6,
      pendingCount: 0,
    });
  });

  it('POST answer resumes the real engine through onAnswer and executes once', async () => {
    const { workspaceDir, engine, executed, runId, stepId } = await suspendedWorkspace();
    const dashboard = await start({
      workspaceDir,
      onAnswer: (id, answer) => engine.answerHuman(id, answer),
    });

    const reply = await postAnswer(
      dashboard,
      runId,
      { answer: true, stepId },
      { origin: `http://127.0.0.1:${dashboard.port}`, 'sec-fetch-site': 'same-origin' },
    );
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toMatchObject({
      ok: true,
      resumed: true,
      result: { status: 'completed' },
    });
    expect(executed).toHaveLength(1);

    const state = await getState(dashboard);
    expect(state.pending).toEqual([]);
    expect(state.traces.map((t) => t.status)).toEqual(['suspended', 'completed']);
    expect(state.summary).toMatchObject({ totalTraces: 2, totalRuns: 1, pendingCount: 0 });

    expect((await postAnswer(dashboard, runId, { answer: true })).status).toBe(404);
    expect(executed).toHaveLength(1);
  });

  it('POST answer without onAnswer saves a checkpoint that a new engine resumes from', async () => {
    const { workspaceDir, runId, stepId } = await suspendedWorkspace();
    const dashboard = await start({ workspaceDir });

    const reply = await postAnswer(dashboard, runId, { answer: false });
    expect(reply.status).toBe(200);
    expect(JSON.parse(reply.body)).toMatchObject({ ok: true, answer: false, resumed: false });

    const checkpoints = JSON.parse(
      fs.readFileSync(path.join(workspaceDir, 'checkpoints.json'), 'utf8'),
    ) as Record<string, Record<string, unknown>>;
    expect(checkpoints[runId][stepId]).toBe(false);
    expect((await getState(dashboard)).pending).toEqual([]);

    let executions = 0;
    const engine = new RufusV3Engine({ workspaceDir, provider, onExecute: () => ++executions });
    const resumed = await engine.ingest(flightEvent, { runId });
    expect(resumed.status).toBe('completed');
    expect(executions).toBe(0);
  });

  it('never overwrites an unreadable checkpoint ledger', async () => {
    const { workspaceDir, runId } = await suspendedWorkspace();
    const ledger = path.join(workspaceDir, 'checkpoints.json');
    fs.writeFileSync(ledger, '{torn');
    const dashboard = await start({ workspaceDir });

    expect((await postAnswer(dashboard, runId, { answer: true })).status).toBe(500);
    expect(fs.readFileSync(ledger, 'utf8')).toBe('{torn');
    expect((await getState(dashboard)).pending).toHaveLength(1);
  });

  it('passes strings through but treats yes and no words as booleans', async () => {
    const { workspaceDir, runId } = await suspendedWorkspace();
    const answers: Array<boolean | string> = [];
    const dashboard = await start({
      workspaceDir,
      onAnswer: async (_, answer) => answers.push(answer),
    });
    for (const answer of ['No', 'yes', 'Move it to Friday']) {
      expect((await postAnswer(dashboard, runId, { answer })).status).toBe(200);
    }
    expect(answers).toEqual([false, true, 'Move it to Friday']);
  });

  it('refuses cross-origin, non-JSON, malformed and stale answers', async () => {
    const { workspaceDir, runId } = await suspendedWorkspace();
    let calls = 0;
    const dashboard = await start({ workspaceDir, onAnswer: async () => ++calls });
    const yes = { answer: true };

    const cases: Array<[number, Promise<Reply>]> = [
      [403, postAnswer(dashboard, runId, yes, { origin: 'https://evil.example' })],
      [403, postAnswer(dashboard, runId, yes, { origin: 'http://127.0.0.1:1' })],
      [403, postAnswer(dashboard, runId, yes, { origin: 'null' })],
      [403, postAnswer(dashboard, runId, yes, { 'sec-fetch-site': 'cross-site' })],
      [415, postAnswer(dashboard, runId, yes, { 'content-type': 'text/plain' })],
      [400, postAnswer(dashboard, runId, '{nope')],
      [400, postAnswer(dashboard, runId, {})],
      [400, postAnswer(dashboard, runId, { answer: 1 })],
      [400, postAnswer(dashboard, runId, { answer: '  ' })],
      [413, postAnswer(dashboard, runId, { answer: 'x'.repeat(70_000) })],
      [404, postAnswer(dashboard, 'run_missing', yes)],
      [404, postAnswer(dashboard, '__proto__', yes)],
      [409, postAnswer(dashboard, runId, { answer: true, stepId: 'older_step' })],
      [405, request(dashboard, `/api/pending/${runId}/answer`)],
    ];
    for (const [status, reply] of cases) {
      expect((await reply).status).toBe(status);
    }
    expect(calls).toBe(0);
    expect((await getState(dashboard)).pending).toHaveLength(1);
  });

  it('rejects a second answer while the first is still resuming', async () => {
    const { workspaceDir, runId } = await suspendedWorkspace();
    let calls = 0;
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));
    const dashboard = await start({
      workspaceDir,
      onAnswer: async () => {
        calls++;
        entered();
        await gate;
      },
    });

    const first = postAnswer(dashboard, runId, { answer: true });
    await started;
    expect((await postAnswer(dashboard, runId, { answer: false })).status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    expect(calls).toBe(1);
  });

  it('reports an onAnswer failure and keeps the question pending', async () => {
    const { workspaceDir, runId } = await suspendedWorkspace();
    const dashboard = await start({
      workspaceDir,
      onAnswer: async () => {
        throw new Error('provider offline');
      },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await postAnswer(dashboard, runId, { answer: true });
      expect(reply.status).toBe(500);
      expect(JSON.parse(reply.body)).toEqual({ error: 'provider offline' });
    }
    expect((await getState(dashboard)).pending).toHaveLength(1);
  });

  it('GET /api/stream pushes a change event when a workspace file changes', async () => {
    const workspaceDir = makeWorkspace();
    const dashboard = await start({ workspaceDir, pollMs: 20 });
    const res = await fetch(`${dashboard.url}api/stream`, { signal: AbortSignal.timeout(4000) });
    expect(res.headers.get('content-type')).toContain('text/event-stream');

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let received = '';
    const readUntil = async (marker: string) => {
      while (!received.includes(marker)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`Stream ended before "${marker}"`);
        received += decoder.decode(value, { stream: true });
      }
    };

    await readUntil('event: ready');
    new RufusV3Store(workspaceDir).addGoal({ title: 'Live', target: 'now' });
    await readUntil('event: change\ndata: {"files":["goals.json"]}');
    await reader.cancel();
  });

  it('GET / serves a self-contained HTML app shell', async () => {
    const dashboard = await start({ workspaceDir: makeWorkspace() });
    const reply = await request(dashboard, '/');
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toContain('text/html');

    for (const text of ['Overview', 'Needs you', 'Traces', 'Goals', 'Schedule', 'Approve', 'Decline']) {
      expect(reply.body).toContain(text);
    }
    for (const text of ['$0 where', 'JIT hit', 'cached', 'tool_write', 'human_suspend', '#212124']) {
      expect(reply.body).toContain(text);
    }
    expect(reply.body).not.toMatch(/(?:src|href)=["']https?:/);
    expect(reply.body).not.toContain('innerHTML');

    const [, nonce, script] = /<script nonce="([^"]+)">([\s\S]*)<\/script>/.exec(reply.body)!;
    expect(reply.headers['content-security-policy']).toContain(`'nonce-${nonce}'`);
    expect(() => new Function(script)).not.toThrow();
    expect((await request(dashboard, '/nope')).status).toBe(404);
  });
});
