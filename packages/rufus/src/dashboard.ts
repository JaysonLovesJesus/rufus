import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { FileCheckpointStore } from '../../lang/src/index';
import {
  RufusV3Store,
  type PendingHuman,
  type TraceRecord,
  type V3Goal,
} from './store';

export interface V3DashboardOptions {
  workspaceDir: string;
  /** Defaults to 4748. Pass 0 for an ephemeral port. */
  port?: number;
  /**
   * Resumes a suspended run, usually `(runId, answer) => engine.answerHuman(runId, answer)`.
   * Without it the answer is only recorded in checkpoints.json and the pending entry removed:
   * nothing re-runs the run, and a separate long-lived engine will not see the new checkpoint.
   */
  onAnswer?: (runId: string, answer: boolean | string) => Promise<unknown>;
  /** How often workspace files are checked while a browser is connected. */
  pollMs?: number;
}

export interface V3DashboardSummary {
  totalCostUsd: number;
  /** Records in traces.jsonl. A resumed run has one record per execution segment. */
  totalTraces: number;
  totalRuns: number;
  cacheHits: number;
  jitHits: number;
  pendingCount: number;
}

export interface V3DashboardState {
  goals: V3Goal[];
  pending: PendingHuman[];
  /** The latest trace records, oldest first. */
  traces: TraceRecord[];
  watches: unknown[];
  senses: unknown;
  summary: V3DashboardSummary;
}

export interface V3Dashboard {
  server: http.Server;
  port: number;
  url: string;
  close(): Promise<void>;
}

const HOST = '127.0.0.1';
const DEFAULT_PORT = 4748;
const DEFAULT_POLL_MS = 500;
const HEARTBEAT_MS = 15_000;
const MAX_TRACES = 200;
const MAX_BODY_BYTES = 64 * 1024;
const WATCHED_FILES = [
  'goals.json',
  'pending-human.json',
  'traces.jsonl',
  'watches.json',
  'senses.json',
];
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// -------------------------------------------------------------------- Workspace reads

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function readJsonFile(filePath: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

function readState(store: RufusV3Store): V3DashboardState {
  const records = store
    .recentTraces(Number.MAX_SAFE_INTEGER)
    .filter((r) => isRecord(r) && typeof r.runId === 'string');
  const pending = store.listPending();
  const watches = readJsonFile(path.join(store.workspaceDir, 'watches.json'));
  const senses = readJsonFile(path.join(store.workspaceDir, 'senses.json'));

  let totalCostUsd = 0;
  let cacheHits = 0;
  let jitHits = 0;
  const runIds = new Set<string>();
  for (const record of records) {
    runIds.add(record.runId);
    totalCostUsd += finite(record.stats?.totalCostUsd);
    cacheHits += finite(record.stats?.cacheHits);
    jitHits += finite(record.stats?.jitHits);
  }

  return {
    goals: store.listGoals(),
    pending,
    traces: records.slice(-MAX_TRACES),
    watches: Array.isArray(watches) ? watches : [],
    senses: senses !== null && typeof senses === 'object' ? senses : {},
    summary: {
      totalCostUsd: Math.round(totalCostUsd * 1e8) / 1e8,
      totalTraces: records.length,
      totalRuns: runIds.size,
      cacheHits,
      jitHits,
      pendingCount: pending.length,
    },
  };
}

function fileSignatures(workspaceDir: string): string[] {
  return WATCHED_FILES.map((name) => {
    try {
      const stat = fs.statSync(path.join(workspaceDir, name));
      return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    } catch {
      return 'missing';
    }
  });
}

// -------------------------------------------------------------------- Answering

/** Same yes/no words as the CLI, so a typed "no" can never reach `if !ask human` as a truthy string. */
function normalizeAnswer(raw: unknown): boolean | string | undefined {
  if (typeof raw === 'boolean') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const word = raw.trim().toLowerCase();
  if (word === 'yes' || word === 'y' || word === 'true') return true;
  if (word === 'no' || word === 'n' || word === 'false') return false;
  return raw;
}

function recordAnswer(store: RufusV3Store, pending: PendingHuman, answer: boolean | string): void {
  // FileCheckpointStore treats an unreadable file as empty, which would erase the write ledger.
  if (fs.existsSync(store.checkpointsPath)) {
    const raw = fs.readFileSync(store.checkpointsPath, 'utf8').trim();
    if (raw && !isRecord(readJsonFile(store.checkpointsPath))) {
      throw new Error('checkpoints.json is not readable, so the answer was not saved');
    }
  }
  new FileCheckpointStore(store.checkpointsPath).set(pending.runId, pending.stepId, answer);
  store.removePending(pending.runId);
}

// -------------------------------------------------------------------- HTTP helpers

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function jsonSafe(value: unknown): unknown {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? null : (JSON.parse(text) as unknown);
  } catch {
    return null;
  }
}

/** Blocks other web pages from approving actions: browsers always label cross-origin POSTs. */
function assertSameOriginJson(req: http.IncomingMessage): void {
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (
    (origin !== undefined && origin.toLowerCase() !== `http://${req.headers.host}`.toLowerCase()) ||
    site === 'cross-site' ||
    site === 'same-site'
  ) {
    throw new HttpError(403, 'Cross-origin requests are not allowed');
  }
  const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
  if (type !== 'application/json') {
    throw new HttpError(415, 'Content-Type must be application/json');
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // Keep draining so the client can still read the 413.
    if (size <= MAX_BODY_BYTES) chunks.push(chunk as Buffer);
  }
  if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Request body is too large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request body must be JSON');
  }
  if (!isRecord(parsed)) throw new HttpError(400, 'Request body must be a JSON object');
  return parsed;
}

// -------------------------------------------------------------------- Server

export async function startV3Dashboard(opts: V3DashboardOptions): Promise<V3Dashboard> {
  const store = new RufusV3Store(opts.workspaceDir);
  const pollMs = opts.pollMs ?? DEFAULT_POLL_MS;
  const clients = new Set<http.ServerResponse>();
  const answering = new Set<string>();
  let poller: NodeJS.Timeout | undefined;
  let signatures: string[] = [];
  let lastBeat = 0;

  const broadcast = (chunk: string): void => {
    for (const client of clients) client.write(chunk);
  };

  const stopPolling = (): void => {
    clearInterval(poller);
    poller = undefined;
  };

  const poll = (): void => {
    const next = fileSignatures(store.workspaceDir);
    const files = WATCHED_FILES.filter((_, i) => next[i] !== signatures[i]);
    signatures = next;
    if (files.length > 0) {
      broadcast(`event: change\ndata: ${JSON.stringify({ files })}\n\n`);
    }
    if (Date.now() - lastBeat >= HEARTBEAT_MS) {
      lastBeat = Date.now();
      broadcast(': keep-alive\n\n');
    }
  };

  const openStream = (res: http.ServerResponse): void => {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      connection: 'keep-alive',
    });
    if (!poller) {
      signatures = fileSignatures(store.workspaceDir);
      lastBeat = Date.now();
      poller = setInterval(poll, pollMs);
    }
    clients.add(res);
    res.on('close', () => {
      clients.delete(res);
      if (clients.size === 0) stopPolling();
    });
    res.write('retry: 2000\nevent: ready\ndata: {}\n\n');
  };

  const answerPending = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    encodedRunId: string,
  ): Promise<void> => {
    assertSameOriginJson(req);
    let runId: string;
    try {
      runId = decodeURIComponent(encodedRunId);
    } catch {
      throw new HttpError(400, 'Malformed run id');
    }
    const body = await readJsonBody(req);
    const answer = normalizeAnswer(body.answer);
    if (answer === undefined) {
      throw new HttpError(400, '"answer" must be true, false or a non-empty string');
    }
    if (answering.has(runId)) {
      throw new HttpError(409, 'This run is already being answered');
    }
    const pending = store.listPending().find((p) => p.runId === runId);
    if (!pending) {
      throw new HttpError(404, `No pending question for run "${runId}"`);
    }
    if (body.stepId !== undefined && body.stepId !== pending.stepId) {
      throw new HttpError(409, 'The question changed. Review the new one before answering');
    }

    // A double click must not resume the same run twice and repeat its writes.
    answering.add(runId);
    try {
      if (opts.onAnswer) {
        const result = await opts.onAnswer(runId, answer);
        sendJson(res, 200, { ok: true, runId, answer, resumed: true, result: jsonSafe(result) });
      } else {
        recordAnswer(store, pending, answer);
        sendJson(res, 200, { ok: true, runId, answer, resumed: false });
      }
    } finally {
      answering.delete(runId);
    }
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cross-origin-resource-policy', 'same-origin');

    // DNS-rebinding guard: a hostile domain resolving to 127.0.0.1 still sends its own Host.
    if (!LOOPBACK_HOST.test(req.headers.host ?? '')) {
      throw new HttpError(403, 'Forbidden host');
    }

    const pathname = (req.url ?? '/').split('?')[0];
    const answerRoute = /^\/api\/pending\/([^/]+)\/answer$/.exec(pathname);
    if (answerRoute) {
      if (req.method !== 'POST') throw new HttpError(405, 'Use POST');
      await answerPending(req, res, answerRoute[1]);
      return;
    }
    if (!['/', '/api/state', '/api/stream', '/favicon.ico'].includes(pathname)) {
      throw new HttpError(404, 'Not found');
    }
    if (req.method !== 'GET') throw new HttpError(405, 'Use GET');

    if (pathname === '/api/state') {
      sendJson(res, 200, readState(store));
    } else if (pathname === '/api/stream') {
      openStream(res);
    } else if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
    } else {
      const nonce = randomBytes(16).toString('base64');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy':
          `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; ` +
          `connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      });
      res.end(renderHtml(nonce));
    }
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = err instanceof HttpError ? err.status : 500;
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? DEFAULT_PORT, HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;

  return {
    server,
    port,
    url: `http://${HOST}:${port}/`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        stopPolling();
        for (const client of clients) client.end();
        clients.clear();
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      }),
  };
}

// -------------------------------------------------------------------- UI

const STYLES = String.raw`
:root {
  color-scheme: dark;
  --bg: #121212; --side: #1a1a1a; --raise: #1a1a1a; --raise-2: #212124; --hover: #29292d;
  --line: rgba(245, 238, 228, 0.08); --line-2: rgba(245, 238, 228, 0.15);
  --ink: #f1ede7; --ink-2: #b6b0a8; --ink-3: #928d86;
  --ok: #4cc38a; --warn: #e5a435; --fail: #ec6a6e;
  --sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, system-ui, sans-serif;
  --mono: "SF Mono", ui-monospace, "JetBrains Mono", Menlo, monospace;
}
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body { background: var(--bg); color: var(--ink); font: 13px/1.5 var(--sans); -webkit-font-smoothing: antialiased; }
[hidden] { display: none !important; }
button { font: inherit; color: inherit; cursor: pointer; }
button:disabled { cursor: default; opacity: 0.5; }
:focus-visible { outline: 2px solid var(--ink-2); outline-offset: 2px; }
h1, h2, h3, p { margin: 0; }
h1 { font-size: 16px; font-weight: 500; }
h2 { font-size: 13px; font-weight: 500; color: var(--ink-2); }
h3 { font-size: 16px; font-weight: 500; overflow-wrap: anywhere; }
.shell { display: grid; grid-template-columns: 216px minmax(0, 1fr); height: 100vh; height: 100dvh; }
.side { background: var(--side); border-right: 1px solid var(--line); display: flex; flex-direction: column; padding: 16px 12px; gap: 16px; }
.brand { font-size: 16px; font-weight: 600; padding: 4px 8px; }
.brand span { color: var(--ink-3); font: 12px var(--mono); margin-left: 8px; }
nav { display: flex; flex-direction: column; gap: 4px; }
.nav { display: flex; align-items: center; gap: 8px; height: 32px; padding: 0 8px; border: 0; border-radius: 6px; background: none; color: var(--ink-2); text-align: left; white-space: nowrap; }
.nav:hover { background: var(--raise-2); color: var(--ink); }
.nav[aria-current="page"] { background: var(--hover); color: var(--ink); font-weight: 500; }
.nav .label { flex: 1; }
.count { font: 12px var(--mono); color: var(--warn); }
kbd { font: 11px var(--mono); color: var(--ink-3); border: 1px solid var(--line-2); border-radius: 6px; min-width: 20px; text-align: center; }
.conn { margin-top: auto; display: flex; align-items: center; gap: 8px; padding: 0 8px; color: var(--ink-3); font-size: 12px; }
.dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); }
.conn.down .dot { background: var(--fail); }
main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.top { display: flex; align-items: baseline; gap: 12px; padding: 16px 24px; border-bottom: 1px solid var(--line); }
.top p { color: var(--ink-3); font-size: 12px; }
.banner { padding: 8px 24px; border-bottom: 1px solid var(--line); background: var(--raise-2); color: var(--ink); }
.banner.error { box-shadow: inset 4px 0 0 var(--fail); }
.view { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.page { flex: 1; overflow: auto; padding: 24px; display: flex; flex-direction: column; gap: 24px; }
.page > * { flex: none; width: 100%; max-width: 920px; }
.stack { display: flex; flex-direction: column; gap: 8px; }
.tiles { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 12px; }
.tile, .card { background: var(--raise-2); border: 1px solid var(--line); border-radius: 12px; box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.04); }
.tile { padding: 16px; }
.tile .label { color: var(--ink-2); font-size: 12px; }
.tile .value { font-size: 28px; font-weight: 500; line-height: 1.3; }
.tile .note { color: var(--ink-3); font-size: 12px; }
.card { padding: 16px; display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.list { border: 1px solid var(--line); border-radius: 12px; overflow: hidden; background: var(--raise); }
.row { display: flex; flex-direction: column; gap: 4px; width: 100%; padding: 12px 16px; border: 0; border-bottom: 1px solid var(--line); background: none; text-align: left; min-width: 0; }
.row:last-child { border-bottom: 0; }
button.row:hover { background: var(--raise-2); }
.row[aria-current="true"] { background: var(--hover); }
.line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.grow { flex: 1; min-width: 0; }
.clip { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta { color: var(--ink-3); font-size: 12px; overflow-wrap: anywhere; }
.num { font-family: var(--mono); font-variant-numeric: tabular-nums; font-size: 12px; color: var(--ink-3); }
.body { color: var(--ink-2); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 240px; overflow: auto; }
.status { font-size: 12px; color: var(--ink-2); white-space: nowrap; }
.status i { font-style: normal; font-weight: 600; margin-right: 4px; color: var(--ink-3); }
.status.ok i { color: var(--ok); }
.status.warn, .status.warn i { color: var(--warn); }
.status.fail, .status.fail i { color: var(--fail); }
.badge { font: 11px var(--mono); border: 1px solid var(--line-2); border-radius: 6px; padding: 0 8px; color: var(--ink-2); white-space: nowrap; }
.badge.free { border-color: var(--ok); color: var(--ok); }
.badge.warn { border-color: var(--warn); color: var(--warn); }
.badge.fail { border-color: var(--fail); color: var(--fail); }
.btn { height: 32px; padding: 0 16px; border-radius: 8px; border: 1px solid var(--line-2); background: var(--raise); }
.btn:hover:enabled { background: var(--hover); }
.btn.primary { background: var(--ink); border-color: var(--ink); color: var(--bg); font-weight: 500; }
.btn.primary:hover:enabled { background: var(--ink-2); }
.link { border: 0; background: none; padding: 0; color: var(--ink-2); text-decoration: underline; text-underline-offset: 4px; }
.error-text { color: var(--fail); overflow-wrap: anywhere; }
dl { display: grid; grid-template-columns: minmax(72px, max-content) minmax(0, 1fr); gap: 4px 16px; margin: 0; }
dt { color: var(--ink-3); }
dd { margin: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
summary { cursor: pointer; color: var(--ink-3); font-size: 12px; }
pre { margin: 8px 0 0; padding: 12px; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; font: 12px/1.5 var(--mono); color: var(--ink-2); white-space: pre-wrap; overflow-wrap: anywhere; max-height: 320px; overflow: auto; }
.md { flex: 1; min-height: 0; display: grid; grid-template-columns: 320px minmax(0, 1fr); }
.master { overflow: auto; border-right: 1px solid var(--line); background: var(--raise); }
.detail { overflow: auto; padding: 24px; display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.detail > * { flex: none; }
.back { display: none; align-self: flex-start; }
.step { padding: 12px 16px; gap: 8px; }
.step.warn { border-color: var(--warn); }
.kind { font: 12px var(--mono); color: var(--ink); }
.empty { color: var(--ink-3); padding: 16px; border: 1px dashed var(--line-2); border-radius: 12px; }
@media (max-width: 760px) {
  .shell { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
  .side { flex-direction: row; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 12px; border-right: 0; border-bottom: 1px solid var(--line); }
  .conn { margin: 0 0 0 auto; }
  nav { order: 3; flex-direction: row; width: 100%; overflow-x: auto; }
  kbd { display: none; }
  .top { padding: 12px 16px; flex-wrap: wrap; }
  .banner { padding: 8px 16px; }
  .page, .detail { padding: 16px; }
  .tiles { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .md { grid-template-columns: minmax(0, 1fr); }
  .master { border-right: 0; }
  .md .detail { display: none; }
  .md.chosen .master { display: none; }
  .md.chosen .detail { display: flex; }
  .back { display: block; }
}
`;

// Plain browser JavaScript. All workspace text is inserted as text nodes, never as markup.
const SCRIPT = String.raw`
(function () {
  'use strict';
  var VIEWS = [['overview', 'Overview'], ['needs', 'Needs you'], ['traces', 'Traces'], ['goals', 'Goals'], ['schedule', 'Schedule']];
  var WHERE_REASON = 'Failed deterministic where constraint';
  var state = null;
  var lastText = '';
  var loading = false;
  var queued = false;
  var ui = { view: 'overview', runId: null, busy: new Map(), errors: new Map(), open: new Set(), loadError: '', notice: '', streamDown: false };

  function h(tag, attrs) {
    var el = document.createElement(tag);
    Object.keys(attrs || {}).forEach(function (key) {
      var value = attrs[key];
      if (value === undefined || value === null || value === false) return;
      if (key === 'onclick') el.addEventListener('click', value);
      else el.setAttribute(key, value === true ? '' : String(value));
    });
    function add(child) {
      if (child === undefined || child === null || child === false || child === '') return;
      if (Array.isArray(child)) child.forEach(add);
      else el.appendChild(typeof child === 'object' ? child : document.createTextNode(String(child)));
    }
    for (var i = 2; i < arguments.length; i++) add(arguments[i]);
    return el;
  }
  function byId(id) { return document.getElementById(id); }
  function isObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }
  function text(v) {
    if (typeof v === 'string') return v;
    if (v === undefined) return '';
    return JSON.stringify(v, null, 2);
  }
  function money(v) {
    var n = Number(v) || 0;
    if (n === 0) return '$0';
    if (n < 0.0001) return '<$0.0001';
    return '$' + n.toFixed(n < 1 ? 4 : 2);
  }
  function when(at) {
    var d = new Date(at || '');
    if (isNaN(d.getTime())) return '';
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }
  function duration(ms) {
    var n = Number(ms) || 0;
    return n < 1000 ? n + ' ms' : (n / 1000).toFixed(1) + ' s';
  }
  function every(ms) {
    var n = Number(ms) || 0;
    if (n >= 86400000) return +(n / 86400000).toFixed(1) + ' d';
    if (n >= 3600000) return +(n / 3600000).toFixed(1) + ' h';
    if (n >= 60000) return +(n / 60000).toFixed(1) + ' min';
    return duration(n);
  }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
  function eventTitle(ev) { return (ev && (ev.subject || ev.body || ev.id)) || 'Event'; }
  function empty(message) { return h('p', { 'class': 'empty' }, message); }
  function badge(label, tone) { return h('span', { 'class': 'badge ' + (tone || '') }, label); }
  function status(kind) {
    var map = {
      needs: ['warn', '!', 'Needs you'], completed: ['ok', '✓', 'Completed'], failed: ['fail', '×', 'Failed'],
      suspended: ['', '‖', 'Suspended'], ok: ['ok', '✓', 'OK'], quiet: ['', '–', 'Quiet'], broken: ['fail', '×', 'Broken'],
      degraded: ['warn', '!', 'Degraded'],
      active: ['ok', '●', 'Active'], done: ['', '✓', 'Done'], closed: ['', '×', 'Closed'], paused: ['', '‖', 'Paused']
    };
    var s = map[kind] || ['', '–', String(kind || 'Unknown')];
    return h('span', { 'class': 'status ' + s[0] }, h('i', { 'aria-hidden': 'true' }, s[1]), s[2]);
  }
  function disclosure(key, label, value) {
    var el = h('details', { open: ui.open.has(key) }, h('summary', { 'data-key': key }, label), h('pre', {}, text(value)));
    el.addEventListener('toggle', function () { if (el.open) ui.open.add(key); else ui.open.delete(key); });
    return el;
  }
  function fields(obj) {
    return h('dl', {}, Object.keys(obj).map(function (k) { return [h('dt', {}, k), h('dd', {}, text(obj[k]))]; }));
  }

  function pendingMap() {
    return new Map(state.pending.map(function (p) { return [p.runId, p]; }));
  }
  function runs() {
    var open = pendingMap();
    var map = new Map();
    state.traces.forEach(function (rec) {
      if (!map.has(rec.runId)) map.set(rec.runId, { runId: rec.runId, segments: [] });
      map.get(rec.runId).segments.push(rec);
    });
    state.pending.forEach(function (p) {
      if (!map.has(p.runId)) map.set(p.runId, { runId: p.runId, segments: [] });
    });
    return Array.from(map.values()).map(function (run) {
      var last = run.segments[run.segments.length - 1];
      var wait = open.get(run.runId);
      run.pending = wait;
      run.event = (last && last.event) || (wait && wait.event) || {};
      run.at = (last && last.at) || (wait && wait.createdAt) || '';
      run.status = wait ? 'needs' : (last && last.status);
      run.cost = run.segments.reduce(function (sum, s) { return sum + (Number(s.stats && s.stats.totalCostUsd) || 0); }, 0);
      run.steps = run.segments.reduce(function (sum, s) { return sum + (Array.isArray(s.trace) ? s.trace.length : 0); }, 0);
      return run;
    }).sort(function (a, b) { return String(b.at).localeCompare(String(a.at)); });
  }

  function go(view, runId) {
    var hash = '#' + view + (runId ? '/' + encodeURIComponent(runId) : '');
    if (location.hash === hash) render(); else location.hash = hash;
  }
  function readHash() {
    var parts = location.hash.slice(1).split('/');
    ui.view = VIEWS.some(function (v) { return v[0] === parts[0]; }) ? parts[0] : 'overview';
    try { ui.runId = parts[1] ? decodeURIComponent(parts[1]) : null; } catch (e) { ui.runId = null; }
  }

  function answer(p, value) {
    if (ui.busy.has(p.runId)) return;
    ui.busy.set(p.runId, value ? 'Approving' : 'Declining');
    ui.errors.delete(p.runId);
    ui.notice = '';
    render();
    fetch('/api/pending/' + encodeURIComponent(p.runId) + '/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ answer: value, stepId: p.stepId })
    }).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error(data.error || 'Request failed (' + res.status + ')');
        var verb = value ? 'Approved.' : 'Declined.';
        ui.notice = data.resumed ? verb : verb + ' The answer is saved, but the run has not been resumed.';
      });
    }).catch(function (err) {
      ui.errors.set(p.runId, err.message);
    }).then(function () {
      ui.busy.delete(p.runId);
      lastText = '';
      render();
      refresh();
    });
  }

  function decision(p) {
    var busy = ui.busy.get(p.runId);
    var error = ui.errors.get(p.runId);
    return h('div', { 'class': 'stack' },
      h('div', { 'class': 'line' },
        h('button', { type: 'button', 'class': 'btn primary', 'data-key': 'yes:' + p.runId, disabled: !!busy, onclick: function () { answer(p, true); } }, 'Approve'),
        h('button', { type: 'button', 'class': 'btn', 'data-key': 'no:' + p.runId, disabled: !!busy, onclick: function () { answer(p, false); } }, 'Decline'),
        busy && h('span', { 'class': 'meta', role: 'status' }, busy + '…')),
      error && h('p', { 'class': 'error-text', role: 'alert' }, error));
  }

  function pendingCard(p, withLink) {
    var ev = p.event || {};
    var refs = isObj(p.refs) ? p.refs : {};
    var plain = {};
    var nested = [];
    Object.keys(refs).forEach(function (k) {
      if (k === 'event') return;
      if (isObj(refs[k])) nested.push(h('div', { 'class': 'stack' }, h('h2', {}, k), fields(refs[k])));
      else plain[k] = refs[k];
    });
    return h('article', { 'class': 'card' },
      h('div', { 'class': 'line' }, status('needs'),
        h('span', { 'class': 'meta' }, [ev.source, ev.from, when(p.createdAt)].filter(Boolean).join(' · '))),
      h('h3', {}, p.question),
      (ev.subject || ev.body) && h('div', {}, ev.subject && h('p', {}, ev.subject), h('p', { 'class': 'body' }, ev.body)),
      Object.keys(plain).length > 0 && fields(plain),
      nested,
      decision(p),
      withLink && h('div', {}, h('button', { type: 'button', 'class': 'link', 'data-key': 'see:' + p.runId, onclick: function () { go('traces', p.runId); } }, 'View trace')));
  }

  function runRow(run, current, prefix) {
    return h('button', { type: 'button', 'class': 'row', 'data-key': prefix + run.runId, 'aria-current': current ? 'true' : null, onclick: function () { go('traces', run.runId); } },
      h('span', { 'class': 'line' }, h('span', { 'class': 'grow clip' }, eventTitle(run.event))),
      h('span', { 'class': 'line' }, status(run.status),
        h('span', { 'class': 'meta grow clip' }, [run.event.source, when(run.at)].filter(Boolean).join(' · ')),
        h('span', { 'class': 'num' }, money(run.cost))));
  }

  function senseList() {
    var list = state.senses && state.senses.senses;
    return Array.isArray(list) ? list.filter(isObj) : [];
  }

  function tile(label, value, note) {
    return h('div', { 'class': 'tile' }, h('div', { 'class': 'label' }, label), h('div', { 'class': 'value' }, value), h('div', { 'class': 'note' }, note));
  }
  function section(title) {
    return h('section', { 'class': 'stack' }, h('h2', {}, title), Array.prototype.slice.call(arguments, 1));
  }

  function overview() {
    var s = state.summary;
    var recent = runs().slice(0, 6);
    var senses = senseList();
    return h('div', { 'class': 'page', 'data-scroll': 'overview' },
      h('div', { 'class': 'tiles' },
        tile('Needs you', s.pendingCount, s.pendingCount ? 'Waiting on your answer' : 'All clear'),
        tile('Runs', s.totalRuns, plural(s.totalTraces, 'trace record')),
        tile('Total spend', money(s.totalCostUsd), 'Across all recorded runs'),
        tile('$0 shortcuts', s.cacheHits + s.jitHits, plural(s.cacheHits, 'cache hit') + ', ' + plural(s.jitHits, 'JIT hit'))),
      state.pending.length > 0 && section('Needs you',
        state.pending.slice(0, 3).map(function (p) { return pendingCard(p, true); }),
        state.pending.length > 3 && h('div', {}, h('button', { type: 'button', 'class': 'link', onclick: function () { go('needs'); } }, 'View all ' + state.pending.length))),
      section('Recent runs', recent.length
        ? h('div', { 'class': 'list' }, recent.map(function (r) { return runRow(r, false, 'recent:'); }))
        : empty('No runs yet. Send Rufus an event and it will appear here.')),
      section('Senses', senses.length
        ? h('div', { 'class': 'list' }, senses.map(function (x) {
            return h('div', { 'class': 'row' },
              h('div', { 'class': 'line' }, h('span', { 'class': 'grow clip' }, x.id || 'Sense'), status(x.status)),
              h('div', { 'class': 'meta' }, x.lastError || (x.lastSuccessAt ? 'Last success ' + when(x.lastSuccessAt) : '')));
          }))
        : empty('No sense health recorded in senses.json.')));
  }

  function needs() {
    return h('div', { 'class': 'page', 'data-scroll': 'needs' },
      state.pending.length ? state.pending.map(function (p) { return pendingCard(p, true); }) : empty('Nothing needs you.'));
  }

  function stepBadges(ev) {
    var out = [];
    var human = ev.target === 'human';
    var where = ev.kind === 'check_spec' && isObj(ev.output) && String(ev.output.reason).indexOf(WHERE_REASON) === 0;
    if (where) out.push(badge('$0 where', 'free'));
    if (ev.jitHit) out.push(badge('JIT hit', 'free'));
    if (ev.cached) out.push(badge(ev.kind === 'ask' && human ? 'saved answer' : 'cached', 'free'));
    if (ev.kind === 'check_spec') out.push(ev.verified ? badge('passed') : badge(where ? 'rejected' : 'not matched', where ? 'warn' : ''));
    else if (ev.verified === true) out.push(badge('verified'));
    else if (ev.verified === false) out.push(badge('failed check', 'fail'));
    if (ev.kind === 'tool_write') out.push(badge(ev.cached ? 'not run again' : 'ran once'));
    if (ev.kind === 'human_suspend') out.push(badge('paused for you', 'warn'));
    return out;
  }

  function step(ev, key) {
    var isAsk = ev.kind === 'ask' || ev.kind === 'session_ask';
    var human = ev.target === 'human';
    var answered = ev.kind === 'ask' && human;
    return h('article', { 'class': 'card step' + (ev.kind === 'human_suspend' ? ' warn' : '') },
      h('div', { 'class': 'line' },
        h('span', { 'class': 'kind' }, ev.kind), h('span', {}, ev.target || ''), stepBadges(ev),
        h('span', { 'class': 'grow' }),
        h('span', { 'class': 'num' }, money(ev.costUsd) + ' · ' + duration(ev.durationMs))),
      ev.prompt && h('p', { 'class': 'body' }, ev.prompt),
      answered && h('p', {}, 'Answer: ' + (ev.output === true ? 'approved' : ev.output === false ? 'declined' : text(ev.output))),
      isAsk && !human && ev.output !== undefined && h('pre', {}, text(ev.output)),
      ev.kind === 'check_spec' && isObj(ev.output) && h('p', { 'class': 'meta' }, ev.output.reason),
      ev.kind === 'tool_write' && h('p', { 'class': 'meta' }, 'Idempotency key ', h('span', { 'class': 'num' }, ev.stepId || 'none')),
      ev.kind === 'tool_write' && disclosure(key + ':receipt', 'Receipt', ev.output),
      ev.refs && Object.keys(ev.refs).length > 0 && disclosure(key + ':refs', 'Inputs', ev.refs),
      ev.kind !== 'tool_write' && (ev.stepId || ev.line) && h('p', { 'class': 'num' }, ev.stepId || 'line ' + ev.line));
  }

  function runDetail(run) {
    return [
      h('button', { type: 'button', 'class': 'link back', 'data-key': 'back', onclick: function () { go('traces'); } }, 'Back to all runs'),
      h('div', { 'class': 'stack' },
        h('div', { 'class': 'line' }, status(run.status), h('span', { 'class': 'num grow' }, run.runId), h('span', { 'class': 'num' }, money(run.cost) + ' · ' + plural(run.steps, 'step'))),
        h('h3', {}, eventTitle(run.event)),
        h('p', { 'class': 'meta' }, [run.event.source, run.event.from, when(run.at)].filter(Boolean).join(' · ')),
        run.event.subject && h('p', { 'class': 'body' }, run.event.body),
        disclosure(run.runId + ':event', 'Event', run.event)),
      run.pending && pendingCard(run.pending, false),
      run.segments.map(function (seg, i) {
        var stats = seg.stats || {};
        var trace = Array.isArray(seg.trace) ? seg.trace : [];
        return section((i === 0 ? 'Run' : 'Resumed') + ' · ' + seg.status + ' · ' + when(seg.at) + ' · ' + money(stats.totalCostUsd),
          trace.length ? trace.map(function (ev, j) { return step(ev, run.runId + ':' + i + ':' + j); }) : empty('No steps recorded.'));
      }),
      run.segments.length === 0 && empty('No trace recorded for this run in the latest records.')
    ];
  }

  function traces() {
    var all = runs();
    if (!all.length) return h('div', { 'class': 'page' }, empty('No traces yet.'));
    var chosen = ui.runId ? all.find(function (r) { return r.runId === ui.runId; }) : null;
    var shown = chosen || (ui.runId ? null : all[0]);
    return h('div', { 'class': 'md' + (ui.runId ? ' chosen' : '') },
      h('div', { 'class': 'master', 'data-scroll': 'master' },
        all.map(function (r) { return runRow(r, shown && r.runId === shown.runId, 'run:'); }),
        state.summary.totalTraces > state.traces.length && h('p', { 'class': 'row meta' }, 'Showing the latest ' + state.traces.length + ' trace records.')),
      h('div', { 'class': 'detail', 'data-scroll': 'detail:' + (shown ? shown.runId : '') },
        shown ? runDetail(shown) : [h('button', { type: 'button', 'class': 'link back', onclick: function () { go('traces'); } }, 'Back to all runs'), empty('That run is not in the latest trace records.')]));
  }

  function goals() {
    var list = state.goals.slice().sort(function (a, b) { return (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1); });
    return h('div', { 'class': 'page', 'data-scroll': 'goals' }, list.length
      ? h('div', { 'class': 'list' }, list.map(function (g) {
          return h('div', { 'class': 'row' },
            h('div', { 'class': 'line' }, h('span', { 'class': 'grow' }, g.title), status(g.status)),
            h('div', { 'class': 'meta' }, 'Target: ' + g.target),
            h('div', { 'class': 'num' }, 'Added ' + when(g.createdAt)));
        }))
      : empty('No goals recorded.'));
  }

  function goalTitle(id) {
    var goal = state.goals.find(function (g) { return g.id === id; });
    return goal ? goal.title : id;
  }

  function schedule() {
    var list = state.watches.filter(isObj).sort(function (a, b) { return (a.fireAt || 0) - (b.fireAt || 0); });
    return h('div', { 'class': 'page', 'data-scroll': 'schedule' }, list.length
      ? h('div', { 'class': 'list' }, list.map(function (w) {
          return h('div', { 'class': 'row' },
            h('div', { 'class': 'line' }, h('span', { 'class': 'grow' }, w.label || w.id || 'Watch'), w.kind && badge(w.kind)),
            h('div', { 'class': 'num' }, w.fireAt ? 'Next ' + when(w.fireAt) : 'No fire time'),
            w.intervalMs && h('div', { 'class': 'meta' }, 'Repeats every ' + every(w.intervalMs)),
            w.lastFiredAt && h('div', { 'class': 'meta' }, 'Last fired ' + when(w.lastFiredAt)),
            w.goalId && h('div', { 'class': 'meta' }, 'Goal: ' + goalTitle(w.goalId)));
        }))
      : empty('Nothing scheduled in watches.json.'));
  }

  function renderChrome() {
    var count = state ? state.pending.length : 0;
    byId('nav').replaceChildren.apply(byId('nav'), VIEWS.map(function (v, i) {
      return h('button', { type: 'button', 'class': 'nav', 'data-key': 'nav:' + v[0], 'aria-current': ui.view === v[0] ? 'page' : null, onclick: function () { go(v[0]); } },
        h('span', { 'class': 'label' }, v[1]),
        v[0] === 'needs' && count > 0 && h('span', { 'class': 'count', 'aria-label': count + ' waiting' }, count),
        h('kbd', { 'aria-hidden': 'true' }, i + 1));
    }));
    byId('conn').className = 'conn' + (ui.streamDown ? ' down' : '');
    byId('conn-text').textContent = ui.streamDown ? 'Reconnecting' : 'Live';
    var problem = ui.loadError || (ui.streamDown ? 'Live updates stopped. Reconnecting.' : '');
    var banner = byId('banner');
    banner.hidden = !(problem || ui.notice);
    banner.className = 'banner' + (problem ? ' error' : '');
    banner.textContent = problem || ui.notice;
  }

  function render() {
    var focusKey = document.activeElement && document.activeElement.getAttribute('data-key');
    var scrolls = new Map();
    document.querySelectorAll('[data-scroll]').forEach(function (el) { scrolls.set(el.getAttribute('data-scroll'), el.scrollTop); });
    renderChrome();
    var title = VIEWS.find(function (v) { return v[0] === ui.view; })[1];
    byId('title').textContent = title;
    document.title = title + ' · Rufus';
    if (!state) {
      byId('view').replaceChildren(h('div', { 'class': 'page' }, empty(ui.loadError ? 'Workspace unavailable.' : 'Loading workspace.')));
      return;
    }
    var views = { overview: overview, needs: needs, traces: traces, goals: goals, schedule: schedule };
    byId('view').replaceChildren(views[ui.view]());
    document.querySelectorAll('[data-scroll]').forEach(function (el) {
      var top = scrolls.get(el.getAttribute('data-scroll'));
      if (top) el.scrollTop = top;
    });
    if (focusKey) {
      var target = Array.from(document.querySelectorAll('[data-key]')).find(function (el) { return el.getAttribute('data-key') === focusKey; });
      if (target) target.focus({ preventScroll: true });
    }
  }

  function refresh() {
    if (loading) { queued = true; return; }
    loading = true;
    fetch('/api/state', { cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error('Could not load the workspace (' + res.status + ').');
      return res.text();
    }).then(function (body) {
      var recovered = ui.loadError !== '';
      ui.loadError = '';
      if (body === lastText && !recovered) return;
      lastText = body;
      state = JSON.parse(body);
      render();
    }).catch(function (err) {
      ui.loadError = err.message || 'Could not load the workspace.';
      render();
    }).then(function () {
      loading = false;
      if (queued) { queued = false; refresh(); }
    });
  }

  window.addEventListener('hashchange', function () { readHash(); render(); });
  window.addEventListener('keydown', function (e) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    var view = VIEWS[Number(e.key) - 1];
    if (view) go(view[0]);
  });

  var stream = new EventSource('/api/stream');
  stream.addEventListener('ready', function () { ui.streamDown = false; renderChrome(); refresh(); });
  stream.addEventListener('change', refresh);
  stream.onerror = function () { ui.streamDown = true; renderChrome(); };

  readHash();
  render();
  refresh();
})();
`;

function renderHtml(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Rufus</title>
<style>${STYLES}</style>
</head>
<body>
<div class="shell">
  <aside class="side">
    <div class="brand">Rufus<span>v3</span></div>
    <nav id="nav" aria-label="Sections"></nav>
    <div id="conn" class="conn" role="status"><span class="dot" aria-hidden="true"></span><span id="conn-text">Live</span></div>
  </aside>
  <main>
    <header class="top"><h1 id="title">Overview</h1></header>
    <div id="banner" class="banner" aria-live="polite" hidden></div>
    <div id="view" class="view"></div>
  </main>
</div>
<script nonce="${nonce}">${SCRIPT}</script>
</body>
</html>
`;
}
