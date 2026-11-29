/**
 * All-7-Pillars Runtime for the Rufus NL-native language (.rf).
 * Zero external dependencies — Node built-ins only.
 *
 * Pillars implemented:
 *  1. Durable Execution & Step Memoization (+ Human-in-the-loop suspend/resume)
 *  2. read/write Idempotency Ledger
 *  3. Hard Resource Budgets (cost, turns, duration)
 *  4. Uniform Trace Recorder + $0 Replay Provider + First-Class eval Runner
 *  5. (Compile-time effect/type checking in checker.ts; runtime typed errors here)
 *  6. Automatic Shape Repair + $0 where-First Spec Verification
 *  7. Semantic Cache + Meaning JIT
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

// ============================================================================
// 1. Typed Runtime Errors
// ============================================================================

export class VerifyFailError extends Error {
  override readonly name = 'VerifyFailError';
  readonly specName: string;
  readonly reason: string;
  readonly draft: unknown;
  readonly attempts: number;

  constructor(specName: string, reason: string, draft: unknown, attempts: number) {
    super(`Verification failed for spec "${specName}" after ${attempts} attempt(s): ${reason}`);
    this.specName = specName;
    this.reason = reason;
    this.draft = draft;
    this.attempts = attempts;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type BudgetMetric = 'cost' | 'turns' | 'duration';

export class BudgetExceededError extends Error {
  override readonly name = 'BudgetExceededError';
  readonly metric: BudgetMetric;
  readonly limit: number;
  readonly actual: number;

  constructor(metric: BudgetMetric, limit: number, actual: number) {
    super(`Budget exceeded for ${metric}: limit=${limit}, actual=${actual}`);
    this.metric = metric;
    this.limit = limit;
    this.actual = actual;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class HumanSuspendError extends Error {
  override readonly name = 'HumanSuspendError';
  readonly runId: string;
  readonly stepId: string;
  readonly question: string;
  readonly refs: Record<string, unknown>;

  constructor(
    runId: string,
    stepId: string,
    question: string,
    refs: Record<string, unknown> = {},
  ) {
    super(`Execution suspended waiting for human input at step "${stepId}": ${question}`);
    this.runId = runId;
    this.stepId = stepId;
    this.question = question;
    this.refs = refs;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class StaleError extends Error {
  override readonly name = 'StaleError';
  readonly resource: string;

  constructor(resource: string, message?: string) {
    super(message ?? `Resource "${resource}" is stale and must be refreshed`);
    this.resource = resource;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

// ============================================================================
// Stable Serialization Helper
// ============================================================================

export function stableJson(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const t = typeof value;
  if (t === 'number' || t === 'boolean' || t === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((item) => stableJson(item)).join(',') + ']';
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const k of keys) {
      if (obj[k] !== undefined) {
        parts.push(`${JSON.stringify(k)}:${stableJson(obj[k])}`);
      }
    }
    return '{' + parts.join(',') + '}';
  }
  return JSON.stringify(String(value));
}

// ============================================================================
// 2. Pillar 1 — Durable Execution & Checkpoint Stores
// ============================================================================

export interface CheckpointStore {
  get(runId: string, stepId: string): unknown | undefined | Promise<unknown | undefined>;
  set(runId: string, stepId: string, value: unknown): void | Promise<void>;
  list(runId: string): Record<string, unknown> | Promise<Record<string, unknown>>;
  has?(runId: string, stepId: string): boolean | Promise<boolean>;
}

export class MemoryCheckpointStore implements CheckpointStore {
  private readonly store = new Map<string, Map<string, unknown>>();

  has(runId: string, stepId: string): boolean {
    return this.store.get(runId)?.has(stepId) ?? false;
  }

  get(runId: string, stepId: string): unknown | undefined {
    return this.store.get(runId)?.get(stepId);
  }

  set(runId: string, stepId: string, value: unknown): void {
    let runMap = this.store.get(runId);
    if (!runMap) {
      runMap = new Map<string, unknown>();
      this.store.set(runId, runMap);
    }
    runMap.set(stepId, value);
  }

  list(runId: string): Record<string, unknown> {
    const runMap = this.store.get(runId);
    if (!runMap) return {};
    const out: Record<string, unknown> = {};
    for (const [k, v] of runMap.entries()) {
      out[k] = v;
    }
    return out;
  }
}

export class FileCheckpointStore implements CheckpointStore {
  private readonly filePath: string;
  private data: Record<string, Record<string, unknown>>;

  constructor(filePath: string) {
    this.filePath = filePath;
    this.data = this.loadFromDisk();
  }

  private loadFromDisk(): Record<string, Record<string, unknown>> {
    try {
      if (!fs.existsSync(this.filePath)) return {};
      const raw = fs.readFileSync(this.filePath, 'utf8').trim();
      if (!raw) return {};
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, Record<string, unknown>>;
      }
      return {};
    } catch {
      return {};
    }
  }

  private saveToDisk(): void {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  has(runId: string, stepId: string): boolean {
    const runObj = this.data[runId];
    return runObj !== undefined && Object.prototype.hasOwnProperty.call(runObj, stepId);
  }

  get(runId: string, stepId: string): unknown | undefined {
    return this.data[runId]?.[stepId];
  }

  set(runId: string, stepId: string, value: unknown): void {
    if (!this.data[runId]) {
      this.data[runId] = {};
    }
    this.data[runId][stepId] = value;
    this.saveToDisk();
  }

  list(runId: string): Record<string, unknown> {
    return { ...(this.data[runId] ?? {}) };
  }
}

// ============================================================================
// 3. Pillar 3 — Hard Resource Budgets
// ============================================================================

export interface Budget {
  maxCostUsd?: number;
  maxTurns?: number;
  maxDurationMs?: number;
}

// ============================================================================
// 4. Pillar 4 — Uniform Trace Recorder, $0 Replay Provider & First-Class Eval
// ============================================================================

export type TraceEventKind = 'ask' | 'check_spec' | 'tool_write' | 'human_suspend' | 'session_ask';

export interface TraceEvent {
  at: string;
  file?: string;
  line?: number;
  stepId?: string;
  kind: TraceEventKind;
  target?: string;
  prompt?: string;
  refs?: Record<string, unknown>;
  output?: unknown;
  verified?: boolean;
  cached?: boolean;
  jitHit?: boolean;
  costUsd: number;
  durationMs: number;
}

export interface ModelMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

export interface SessionTool {
  name: string;
  description?: string;
  fn: (...args: unknown[]) => unknown | Promise<unknown>;
}

export interface ModelAskRequest {
  target: string;
  prompt: string;
  refs?: Record<string, unknown>;
  expectedType?: string;
  structSchema?: StructFieldSchema[];
  messages?: ModelMessage[];
  tools?: SessionTool[];
}

export interface ModelAskResponse {
  output: unknown;
  costUsd?: number;
}

export interface ModelVerifyRequest {
  specName: string;
  meaning: string;
  draft: unknown;
  refs?: Record<string, unknown>;
}

export interface ModelVerifyResponse {
  passed: boolean;
  reason?: string;
  costUsd?: number;
}

export interface ModelProvider {
  ask(req: ModelAskRequest): Promise<ModelAskResponse>;
  verify(req: ModelVerifyRequest): Promise<ModelVerifyResponse>;
}

/**
 * Replays recorded `ask` and `check_spec` outputs from a TraceEvent log in <1ms
 * for $0 with zero network calls.
 */
export class ReplayModelProvider implements ModelProvider {
  private readonly askByExactKey = new Map<string, TraceEvent[]>();
  private readonly askByPromptKey = new Map<string, TraceEvent[]>();
  private readonly askQueue: TraceEvent[] = [];

  private readonly verifyByExactKey = new Map<string, TraceEvent[]>();
  private readonly verifyBySpecKey = new Map<string, TraceEvent[]>();
  private readonly verifyQueue: TraceEvent[] = [];

  constructor(traceEvents: TraceEvent[]) {
    for (const ev of traceEvents) {
      if (ev.kind === 'ask' || ev.kind === 'session_ask') {
        const target = ev.target ?? 'default';
        const prompt = ev.prompt ?? '';
        const exactKey = `${target}\0${prompt}\0${stableJson(ev.refs ?? {})}`;
        const promptKey = `${target}\0${prompt}`;
        this.pushMap(this.askByExactKey, exactKey, ev);
        this.pushMap(this.askByPromptKey, promptKey, ev);
        this.askQueue.push(ev);
      } else if (ev.kind === 'check_spec') {
        const specName = ev.target ?? '';
        const draftKey = `${specName}\0${stableJson(ev.refs?.draft ?? ev.prompt ?? '')}`;
        this.pushMap(this.verifyByExactKey, draftKey, ev);
        this.pushMap(this.verifyBySpecKey, specName, ev);
        this.verifyQueue.push(ev);
      }
    }
  }

  private pushMap(map: Map<string, TraceEvent[]>, key: string, ev: TraceEvent): void {
    let arr = map.get(key);
    if (!arr) {
      arr = [];
      map.set(key, arr);
    }
    arr.push(ev);
  }

  private takeFromMap(map: Map<string, TraceEvent[]>, key: string): TraceEvent | undefined {
    const arr = map.get(key);
    if (!arr || arr.length === 0) return undefined;
    return arr.shift();
  }

  async ask(req: ModelAskRequest): Promise<ModelAskResponse> {
    const target = req.target ?? 'default';
    const exactKey = `${target}\0${req.prompt}\0${stableJson(req.refs ?? {})}`;
    const promptKey = `${target}\0${req.prompt}`;

    const ev =
      this.takeFromMap(this.askByExactKey, exactKey) ??
      this.takeFromMap(this.askByPromptKey, promptKey) ??
      this.askQueue.shift();

    if (!ev) {
      throw new Error(
        `ReplayModelProvider: no recorded ask event matching target="${target}" prompt="${req.prompt}"`,
      );
    }
    return { output: ev.output, costUsd: 0 };
  }

  async verify(req: ModelVerifyRequest): Promise<ModelVerifyResponse> {
    const exactKey = `${req.specName}\0${stableJson(req.draft)}`;
    const ev =
      this.takeFromMap(this.verifyByExactKey, exactKey) ??
      this.takeFromMap(this.verifyBySpecKey, req.specName) ??
      this.verifyQueue.shift();

    if (!ev) {
      throw new Error(
        `ReplayModelProvider: no recorded check_spec event matching spec="${req.specName}"`,
      );
    }
    const passed = ev.verified ?? Boolean(ev.output);
    const reason =
      typeof ev.output === 'object' && ev.output !== null && 'reason' in ev.output
        ? String((ev.output as { reason?: unknown }).reason ?? '')
        : passed
          ? 'Replayed pass'
          : 'Replayed fail';
    return { passed, reason, costUsd: 0 };
  }
}

export interface EvalCase<TInput = unknown, TExpected = unknown> {
  name?: string;
  input: TInput;
  expected?: TExpected;
  check?: (output: unknown, expected?: TExpected) => boolean | Promise<boolean>;
}

export interface EvalFailure {
  index: number;
  caseName?: string;
  input: unknown;
  expected?: unknown;
  actual?: unknown;
  error?: string;
}

export interface EvalOptions<TInput = unknown, TExpected = unknown, TOutput = unknown> {
  name: string;
  dataset: Array<EvalCase<TInput, TExpected>>;
  run: (input: TInput, index: number) => Promise<TOutput> | TOutput;
  minPassRate?: number;
  runtime?: RufusRuntime;
  getCostUsd?: () => number;
}

export interface EvalResult {
  name: string;
  passed: number;
  total: number;
  passRate: number;
  metThreshold: boolean;
  failures: EvalFailure[];
  totalCostUsd: number;
  totalDurationMs: number;
}

export async function runEval<TInput = unknown, TExpected = unknown, TOutput = unknown>(
  opts: EvalOptions<TInput, TExpected, TOutput>,
): Promise<EvalResult> {
  const startedAt = Date.now();
  const costBefore = opts.getCostUsd
    ? opts.getCostUsd()
    : opts.runtime
      ? opts.runtime.stats().totalCostUsd
      : 0;

  let passed = 0;
  const failures: EvalFailure[] = [];

  for (let i = 0; i < opts.dataset.length; i++) {
    const c = opts.dataset[i];
    try {
      const actual = await opts.run(c.input, i);
      let ok: boolean;
      if (c.check) {
        ok = await c.check(actual, c.expected);
      } else if (c.expected !== undefined) {
        ok = stableJson(actual) === stableJson(c.expected);
      } else {
        ok = Boolean(actual);
      }

      if (ok) {
        passed++;
      } else {
        failures.push({
          index: i,
          caseName: c.name,
          input: c.input,
          expected: c.expected,
          actual,
        });
      }
    } catch (err) {
      failures.push({
        index: i,
        caseName: c.name,
        input: c.input,
        expected: c.expected,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const total = opts.dataset.length;
  const passRate = total === 0 ? 1 : passed / total;
  const threshold = opts.minPassRate ?? 1;
  const costAfter = opts.getCostUsd
    ? opts.getCostUsd()
    : opts.runtime
      ? opts.runtime.stats().totalCostUsd
      : 0;

  return {
    name: opts.name,
    passed,
    total,
    passRate,
    metThreshold: passRate >= threshold,
    failures,
    totalCostUsd: Math.max(0, costAfter - costBefore),
    totalDurationMs: Date.now() - startedAt,
  };
}

// ============================================================================
// 5. Pillar 6 — Automatic Shape Repair & Spec Definitions
// ============================================================================

export interface StructFieldSchema {
  name: string;
  type: string;
  optional?: boolean;
}

export interface SpecDefinition {
  meaning: string;
  whereFn?: (draft: unknown) => boolean;
  where?: (draft: unknown) => boolean;
}

function stripMarkdownFences(text: string): string {
  const trimmed = text.trim();
  const fenceMatch = trimmed.match(/^```(?:json|JSON|[a-zA-Z0-9_-]*)?\s*\n?([\s\S]*?)\n?```$/);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }
  return trimmed;
}

function tryParseJsonCandidate(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const stripped = stripMarkdownFences(raw);
  try {
    return JSON.parse(stripped);
  } catch {
    // Attempt to extract the first top-level JSON object or array from prose
    const firstObj = stripped.indexOf('{');
    const lastObj = stripped.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      try {
        return JSON.parse(stripped.slice(firstObj, lastObj + 1));
      } catch {
        // continue
      }
    }
    const firstArr = stripped.indexOf('[');
    const lastArr = stripped.lastIndexOf(']');
    if (firstArr !== -1 && lastArr > firstArr) {
      try {
        return JSON.parse(stripped.slice(firstArr, lastArr + 1));
      } catch {
        // continue
      }
    }
    return null;
  }
}

function coercePrimitiveOrType(
  value: unknown,
  rawType: string,
  structs: Map<string, StructFieldSchema[]>,
): { ok: true; value: unknown } | { ok: false } {
  const optional = rawType.endsWith('?');
  const type = optional ? rawType.slice(0, -1).trim() : rawType.trim();

  if (value === null || value === undefined) {
    return optional ? { ok: true, value: undefined } : { ok: false };
  }

  // Array syntax: T[] or List<T>
  let elemType: string | null = null;
  if (type.endsWith('[]')) {
    elemType = type.slice(0, -2).trim();
  } else if (type.startsWith('List<') && type.endsWith('>')) {
    elemType = type.slice(5, -1).trim();
  } else if (type.startsWith('Array<') && type.endsWith('>')) {
    elemType = type.slice(6, -1).trim();
  }

  if (elemType !== null) {
    const parsedArr = typeof value === 'string' ? tryParseJsonCandidate(value) : value;
    if (!Array.isArray(parsedArr)) return { ok: false };
    const out: unknown[] = [];
    for (const item of parsedArr) {
      const coerced = coercePrimitiveOrType(item, elemType, structs);
      if (!coerced.ok) return { ok: false };
      out.push(coerced.value);
    }
    return { ok: true, value: out };
  }

  // Nested registered struct
  if (structs.has(type)) {
    const repaired = repairStructValue(value, type, structs);
    if (repaired === null) return { ok: false };
    return { ok: true, value: repaired };
  }

  switch (type.toLowerCase()) {
    case 'any':
    case 'unknown':
      return { ok: true, value };

    case 'string':
    case 'str':
      if (typeof value === 'string') return { ok: true, value };
      if (typeof value === 'number' || typeof value === 'boolean') {
        return { ok: true, value: String(value) };
      }
      return { ok: false };

    case 'number':
    case 'float':
    case 'int':
    case 'integer': {
      let num: number;
      if (typeof value === 'number') {
        num = value;
      } else if (typeof value === 'string') {
        const cleaned = value.trim().replace(/^\$/, '').replace(/,/g, '');
        if (cleaned === '') return { ok: false };
        num = Number(cleaned);
      } else {
        return { ok: false };
      }
      if (!Number.isFinite(num)) return { ok: false };
      if (type.toLowerCase() === 'int' || type.toLowerCase() === 'integer') {
        num = Math.trunc(num);
      }
      return { ok: true, value: num };
    }

    case 'boolean':
    case 'bool': {
      if (typeof value === 'boolean') return { ok: true, value };
      if (typeof value === 'string') {
        const low = value.trim().toLowerCase();
        if (low === 'true' || low === '1' || low === 'yes') return { ok: true, value: true };
        if (low === 'false' || low === '0' || low === 'no') return { ok: true, value: false };
        return { ok: false };
      }
      if (typeof value === 'number') {
        if (value === 1) return { ok: true, value: true };
        if (value === 0) return { ok: true, value: false };
      }
      return { ok: false };
    }

    case 'array':
    case 'list': {
      const parsedArr = typeof value === 'string' ? tryParseJsonCandidate(value) : value;
      if (Array.isArray(parsedArr)) return { ok: true, value: parsedArr };
      return { ok: false };
    }

    default:
      return { ok: true, value };
  }
}

/**
 * Repairs and coerces raw model output to match a registered struct schema.
 * Strips markdown fences, coerces stringified primitives, strips extra keys,
 * and returns `null` cleanly if any required field is missing, null, or uncoercible.
 */
export function repairStructValue(
  raw: unknown,
  structName: string,
  structs: Map<string, StructFieldSchema[]>,
): Record<string, unknown> | null {
  const fields = structs.get(structName);
  if (!fields) return null;

  const candidate = tryParseJsonCandidate(raw);
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }

  const source = candidate as Record<string, unknown>;
  const lowerKeyMap = new Map<string, string>();
  for (const k of Object.keys(source)) {
    lowerKeyMap.set(k.toLowerCase(), k);
  }

  const repaired: Record<string, unknown> = {};

  for (const field of fields) {
    const isOptional = Boolean(field.optional || field.type.endsWith('?'));
    let rawVal: unknown;
    if (Object.prototype.hasOwnProperty.call(source, field.name)) {
      rawVal = source[field.name];
    } else {
      const ciKey = lowerKeyMap.get(field.name.toLowerCase());
      rawVal = ciKey !== undefined ? source[ciKey] : undefined;
    }

    if (rawVal === undefined || rawVal === null) {
      if (isOptional) {
        continue;
      }
      return null;
    }

    const coerced = coercePrimitiveOrType(rawVal, field.type, structs);
    if (!coerced.ok) {
      return null;
    }
    if (coerced.value !== undefined) {
      repaired[field.name] = coerced.value;
    }
  }

  return repaired;
}

// ============================================================================
// 6. Pillar 7 — Semantic Cache & Meaning JIT
// ============================================================================

export class SemanticCache {
  private readonly entries = new Map<string, unknown>();

  makeKey(
    target: string,
    prompt: string,
    expectedType: string | undefined,
    refs: Record<string, unknown> | undefined,
  ): string {
    const payload = `${target}\0${prompt}\0${expectedType ?? ''}\0${stableJson(refs ?? {})}`;
    return createHash('sha256').update(payload).digest('hex');
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  get(key: string): unknown | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: unknown): void {
    this.entries.set(key, value);
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

interface JitExample {
  normalized: string;
  tokens: Set<string>;
  result: boolean;
}

interface SpecJitState {
  examples: JitExample[];
  exactVotes: Map<string, { pos: number; neg: number }>;
  posCount: number;
  negCount: number;
  posTokenFreq: Map<string, number>;
  negTokenFreq: Map<string, number>;
}

export interface JitPrediction {
  result: boolean;
  confidence: number;
}

function normalizeForJit(draft: unknown): string {
  const raw = typeof draft === 'string' ? draft : stableJson(draft);
  return raw.toLowerCase().replace(/\s+/g, ' ').trim();
}

function tokenizeForJit(normalized: string): Set<string> {
  const matches = normalized.match(/[a-z0-9_]+/g) ?? [];
  return new Set(matches);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const tok of a) {
    if (b.has(tok)) inter++;
  }
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * MeaningJIT learns local token-signature classifiers from `checkSpec` calls.
 * Once a spec has >= 3 recorded examples with consistent token signatures,
 * high-confidence matches (>= 0.85) are evaluated locally in <0.1ms for $0.
 */
export class MeaningJIT {
  private readonly minExamples: number;
  private readonly minConfidence: number;
  private readonly specs = new Map<string, SpecJitState>();

  constructor(opts?: { minExamples?: number; minConfidence?: number }) {
    this.minExamples = opts?.minExamples ?? 3;
    this.minConfidence = opts?.minConfidence ?? 0.85;
  }

  record(specName: string, textOrDraft: unknown, result: boolean): void {
    const normalized = normalizeForJit(textOrDraft);
    const tokens = tokenizeForJit(normalized);

    let state = this.specs.get(specName);
    if (!state) {
      state = {
        examples: [],
        exactVotes: new Map(),
        posCount: 0,
        negCount: 0,
        posTokenFreq: new Map(),
        negTokenFreq: new Map(),
      };
      this.specs.set(specName, state);
    }

    state.examples.push({ normalized, tokens, result });

    let votes = state.exactVotes.get(normalized);
    if (!votes) {
      votes = { pos: 0, neg: 0 };
      state.exactVotes.set(normalized, votes);
    }
    if (result) {
      votes.pos++;
      state.posCount++;
      for (const tok of tokens) {
        state.posTokenFreq.set(tok, (state.posTokenFreq.get(tok) ?? 0) + 1);
      }
    } else {
      votes.neg++;
      state.negCount++;
      for (const tok of tokens) {
        state.negTokenFreq.set(tok, (state.negTokenFreq.get(tok) ?? 0) + 1);
      }
    }
  }

  predict(specName: string, textOrDraft: unknown): JitPrediction | null {
    const state = this.specs.get(specName);
    if (!state || state.examples.length < this.minExamples) {
      return null;
    }

    const normalized = normalizeForJit(textOrDraft);
    const tokens = tokenizeForJit(normalized);

    // 1. Exact normalized match with consistent history
    const exact = state.exactVotes.get(normalized);
    if (exact) {
      const total = exact.pos + exact.neg;
      if (exact.pos > 0 && exact.neg === 0) {
        return { result: true, confidence: 0.99 };
      }
      if (exact.neg > 0 && exact.pos === 0) {
        return { result: false, confidence: 0.99 };
      }
      // Conflicting exact observations: low confidence -> fall back to model
      const maj = Math.max(exact.pos, exact.neg) / total;
      return { result: exact.pos >= exact.neg, confidence: Math.min(0.6, maj) };
    }

    if (tokens.size === 0) {
      return null;
    }

    // 2. Nearest-neighbor Jaccard similarity by polarity
    let maxPosSim = 0;
    let maxNegSim = 0;
    for (const ex of state.examples) {
      const sim = jaccardSimilarity(tokens, ex.tokens);
      if (ex.result) {
        if (sim > maxPosSim) maxPosSim = sim;
      } else {
        if (sim > maxNegSim) maxNegSim = sim;
      }
    }

    // Conflict guard: if input closely matches both positive and negative examples, bail out
    if (maxPosSim >= 0.5 && maxNegSim >= 0.5 && Math.abs(maxPosSim - maxNegSim) < 0.25) {
      return { result: maxPosSim >= maxNegSim, confidence: 0.5 };
    }

    // 3. Both polarities observed: Bernoulli Naive Bayes + similarity margin
    if (state.posCount > 0 && state.negCount > 0) {
      const vocab = new Set<string>([
        ...state.posTokenFreq.keys(),
        ...state.negTokenFreq.keys(),
      ]);
      let logPos = Math.log((state.posCount + 1) / (state.examples.length + 2));
      let logNeg = Math.log((state.negCount + 1) / (state.examples.length + 2));
      let matchedVocabTokens = 0;

      for (const tok of tokens) {
        if (!vocab.has(tok)) continue;
        matchedVocabTokens++;
        const pPos = ((state.posTokenFreq.get(tok) ?? 0) + 1) / (state.posCount + 2);
        const pNeg = ((state.negTokenFreq.get(tok) ?? 0) + 1) / (state.negCount + 2);
        logPos += Math.log(pPos);
        logNeg += Math.log(pNeg);
      }

      if (matchedVocabTokens === 0) {
        return null;
      }

      const maxLog = Math.max(logPos, logNeg);
      const ePos = Math.exp(logPos - maxLog);
      const eNeg = Math.exp(logNeg - maxLog);
      const probPos = ePos / (ePos + eNeg);
      const predicted = probPos >= 0.5;
      const nbConf = predicted ? probPos : 1 - probPos;

      const winSim = predicted ? maxPosSim : maxNegSim;
      const loseSim = predicted ? maxNegSim : maxPosSim;

      // Require clear token signature support (not just prior skew)
      if (winSim < 0.35 || winSim <= loseSim) {
        return { result: predicted, confidence: Math.min(0.75, nbConf * winSim) };
      }

      const combined = Math.min(0.98, 0.5 * nbConf + 0.5 * Math.min(1, winSim + 0.25));
      return { result: predicted, confidence: combined };
    }

    // 4. Single-polarity history (>= minExamples all true or all false):
    // Check core consistent signature tokens (appearing in >= 80% of examples)
    const isPositiveOnly = state.posCount > 0;
    const count = isPositiveOnly ? state.posCount : state.negCount;
    const freqMap = isPositiveOnly ? state.posTokenFreq : state.negTokenFreq;
    const bestSim = isPositiveOnly ? maxPosSim : maxNegSim;

    const coreTokens: string[] = [];
    for (const [tok, freq] of freqMap.entries()) {
      if (freq / count >= 0.8) {
        coreTokens.push(tok);
      }
    }

    let coreHitRatio = 0;
    if (coreTokens.length > 0) {
      let hits = 0;
      for (const tok of coreTokens) {
        if (tokens.has(tok)) hits++;
      }
      coreHitRatio = hits / coreTokens.length;
    }

    if (coreTokens.length > 0 && coreHitRatio >= 0.8 && bestSim >= 0.4) {
      const confidence = Math.min(0.96, 0.85 + 0.11 * bestSim);
      return { result: isPositiveOnly, confidence };
    }

    if (bestSim >= 0.75) {
      const confidence = Math.min(0.95, 0.85 + 0.1 * ((bestSim - 0.75) / 0.25));
      return { result: isPositiveOnly, confidence };
    }

    return { result: isPositiveOnly, confidence: bestSim * 0.8 };
  }

  shouldUse(prediction: JitPrediction | null): prediction is JitPrediction {
    return prediction !== null && prediction.confidence >= this.minConfidence;
  }

  exampleCount(specName: string): number {
    return this.specs.get(specName)?.examples.length ?? 0;
  }

  clear(): void {
    this.specs.clear();
  }
}

// ============================================================================
// 7. Session Class (Multi-turn Agentic Session with Budget & History)
// ============================================================================

export interface SessionOptions {
  tier?: string;
  tools?: SessionTool[];
  maxTurns?: number;
  maxCost?: number;
  maxDurationMs?: number;
}

export interface SessionAskOptions {
  refs?: Record<string, unknown>;
  expectedType?: string;
  stepId?: string;
  file?: string;
  line?: number;
  maxRetries?: number;
}

export class Session {
  readonly tier: string;
  readonly tools: SessionTool[];
  readonly history: ModelMessage[] = [];
  readonly budget: Budget;

  private readonly runtime: RufusRuntime;
  private readonly startedAt: number;
  private sessionTurns = 0;
  private sessionCostUsd = 0;

  constructor(runtime: RufusRuntime, opts: SessionOptions = {}) {
    this.runtime = runtime;
    this.tier = opts.tier ?? 'default';
    this.tools = opts.tools ?? [];
    this.budget = {
      maxTurns: opts.maxTurns,
      maxCostUsd: opts.maxCost,
      maxDurationMs: opts.maxDurationMs,
    };
    this.startedAt = Date.now();
  }

  private checkSessionBudget(): void {
    const elapsed = Date.now() - this.startedAt;
    if (this.budget.maxDurationMs !== undefined && elapsed > this.budget.maxDurationMs) {
      throw new BudgetExceededError('duration', this.budget.maxDurationMs, elapsed);
    }
    if (this.budget.maxCostUsd !== undefined && this.sessionCostUsd >= this.budget.maxCostUsd) {
      throw new BudgetExceededError('cost', this.budget.maxCostUsd, this.sessionCostUsd);
    }
    if (this.budget.maxTurns !== undefined && this.sessionTurns >= this.budget.maxTurns) {
      throw new BudgetExceededError('turns', this.budget.maxTurns, this.sessionTurns + 1);
    }
  }

  async ask<T = unknown>(prompt: string, opts: SessionAskOptions = {}): Promise<T> {
    this.checkSessionBudget();

    const start = Date.now();
    const { output, costUsd } = await this.runtime._executeSessionAsk({
      tier: this.tier,
      prompt,
      refs: opts.refs,
      expectedType: opts.expectedType,
      messages: [...this.history],
      tools: this.tools,
      stepId: opts.stepId,
      file: opts.file,
      line: opts.line,
      maxRetries: opts.maxRetries,
      checkExtraBudget: () => this.checkSessionBudget(),
    });

    this.sessionTurns++;
    this.sessionCostUsd += costUsd;
    this.history.push({ role: 'user', content: prompt });
    this.history.push({
      role: 'assistant',
      content: typeof output === 'string' ? output : stableJson(output),
    });

    // Keep elapsed accounted for in session
    void start;
    return output as T;
  }

  stats(): { turns: number; costUsd: number; messages: number } {
    return {
      turns: this.sessionTurns,
      costUsd: this.sessionCostUsd,
      messages: this.history.length,
    };
  }
}

// ============================================================================
// 8. RufusRuntime (All 7 Pillars Unified)
// ============================================================================

export interface RufusRuntimeOptions {
  provider: ModelProvider;
  runId?: string;
  checkpoints?: CheckpointStore;
  budget?: Budget;
  cache?: SemanticCache;
  enableCache?: boolean;
  jit?: MeaningJIT;
  enableJit?: boolean;
  defaultMaxRetries?: number;
}

export interface AskOptions {
  target?: string;
  prompt: string;
  refs?: Record<string, unknown>;
  expectedType?: string;
  stepId?: string;
  file?: string;
  line?: number;
  maxRetries?: number;
  noCache?: boolean;
}

export interface CheckSpecOptions {
  refs?: Record<string, unknown>;
  stepId?: string;
  file?: string;
  line?: number;
}

export interface CheckSpecResult {
  passed: boolean;
  reason: string;
  costUsd: number;
  jitHit: boolean;
}

export interface RuntimeStats {
  totalCostUsd: number;
  turns: number;
  cacheHits: number;
  jitHits: number;
  writeSteps: number;
  traceCount: number;
}

export class RufusRuntime {
  readonly runId: string;
  readonly checkpoints: CheckpointStore;
  readonly trace: TraceEvent[] = [];
  readonly cache: SemanticCache;
  readonly jit: MeaningJIT;

  private readonly provider: ModelProvider;
  private readonly budget: Budget;
  private readonly enableCache: boolean;
  private readonly enableJit: boolean;
  private readonly defaultMaxRetries: number;
  private readonly startedAt: number;

  private readonly structs = new Map<string, StructFieldSchema[]>();
  private readonly specs = new Map<string, SpecDefinition>();
  private readonly spawnedTasks: Array<Promise<unknown>> = [];

  private totalCostUsd = 0;
  private turns = 0;
  private cacheHits = 0;
  private jitHits = 0;
  private writeStepsCount = 0;
  private autoStepSeq = 0;

  constructor(options: RufusRuntimeOptions) {
    this.provider = options.provider;
    this.runId = options.runId ?? `run_${randomUUID()}`;
    this.checkpoints = options.checkpoints ?? new MemoryCheckpointStore();
    this.budget = options.budget ?? {};
    this.cache = options.cache ?? new SemanticCache();
    this.enableCache = options.enableCache ?? true;
    this.jit = options.jit ?? new MeaningJIT();
    this.enableJit = options.enableJit ?? true;
    this.defaultMaxRetries = options.defaultMaxRetries ?? 2;
    this.startedAt = Date.now();
  }

  // ------------------------------------------------------------------ Schema Registration (Pillar 6)

  registerStruct(
    nameOrDef: string | { name: string; fields: StructFieldSchema[] | Record<string, string> },
    fieldsArg?: StructFieldSchema[] | Record<string, string>,
  ): void {
    const name = typeof nameOrDef === 'string' ? nameOrDef : nameOrDef.name;
    const fields = typeof nameOrDef === 'string' ? (fieldsArg ?? []) : nameOrDef.fields;
    if (Array.isArray(fields)) {
      this.structs.set(name, fields);
      return;
    }
    const normalized: StructFieldSchema[] = Object.entries(fields).map(([fieldName, rawType]) => {
      const optional = rawType.endsWith('?');
      return {
        name: fieldName,
        type: optional ? rawType.slice(0, -1).trim() : rawType.trim(),
        optional,
      };
    });
    this.structs.set(name, normalized);
  }

  registerSpec(
    nameOrDef: string | (SpecDefinition & { name: string }),
    defArg?: SpecDefinition,
  ): void {
    const name = typeof nameOrDef === 'string' ? nameOrDef : nameOrDef.name;
    const def = typeof nameOrDef === 'string' ? defArg! : nameOrDef;
    const rawWhere = def.whereFn ?? def.where;
    this.specs.set(name, {
      meaning: def.meaning,
      whereFn: rawWhere
        ? (draft: unknown) => {
            if (typeof draft === 'string') {
              const wrapped = Object.assign(new String(draft), {
                len: () => draft.length,
                sentences: () => draft.split(/[.!?]+/).map((s) => s.trim()).filter(Boolean).length,
              });
              return rawWhere(wrapped);
            }
            return rawWhere(draft);
          }
        : undefined,
    });
  }

  // ------------------------------------------------------------------ Pillar 1: Durable Execution

  private async hasCheckpoint(runId: string, stepId: string): Promise<boolean> {
    if (typeof this.checkpoints.has === 'function') {
      return Boolean(await this.checkpoints.has(runId, stepId));
    }
    const val = await this.checkpoints.get(runId, stepId);
    return val !== undefined;
  }

  async step<T>(stepId: string, fn: () => T | Promise<T>): Promise<T> {
    if (await this.hasCheckpoint(this.runId, stepId)) {
      return (await this.checkpoints.get(this.runId, stepId)) as T;
    }
    const value = await fn();
    await this.checkpoints.set(this.runId, stepId, value);
    return value;
  }

  async provideHumanAnswer(runId: string, stepId: string, answer: unknown): Promise<void> {
    await this.checkpoints.set(runId, stepId, answer);
  }

  // ------------------------------------------------------------------ Pillar 2: Write Idempotency Ledger

  async writeStep<T>(
    stepId: string,
    toolName: string,
    fn: () => T | Promise<T>,
    meta?: { file?: string; line?: number; refs?: Record<string, unknown> },
  ): Promise<T> {
    const start = Date.now();
    const effectiveStepId =
      meta?.refs?.args !== undefined
        ? `${stepId}:${createHash('sha256').update(stableJson(meta.refs.args)).digest('hex').slice(0, 12)}`
        : stepId;
    if (await this.hasCheckpoint(this.runId, effectiveStepId)) {
      const saved = (await this.checkpoints.get(this.runId, effectiveStepId)) as T;
      this.trace.push({
        at: new Date().toISOString(),
        file: meta?.file,
        line: meta?.line,
        stepId: effectiveStepId,
        kind: 'tool_write',
        target: toolName,
        refs: meta?.refs,
        output: saved,
        cached: true,
        jitHit: false,
        costUsd: 0,
        durationMs: Date.now() - start,
      });
      return saved;
    }

    const receipt = await fn();
    await this.checkpoints.set(this.runId, effectiveStepId, receipt);
    this.writeStepsCount++;
    this.trace.push({
      at: new Date().toISOString(),
      file: meta?.file,
      line: meta?.line,
      stepId: effectiveStepId,
      kind: 'tool_write',
      target: toolName,
      refs: meta?.refs,
      output: receipt,
      cached: false,
      jitHit: false,
      costUsd: 0,
      durationMs: Date.now() - start,
    });
    return receipt;
  }

  /** Format any value cleanly for template interpolation (prevents `[object Object]`). */
  fmt(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    if (Array.isArray(value)) {
      return value.map((item) => this.fmt(item)).join(', ');
    }
    if (typeof value === 'object') {
      const obj = value as Record<string, unknown>;
      for (const k of ['title', 'summary', 'action', 'text', 'description', 'name', 'task']) {
        if (typeof obj[k] === 'string' && obj[k]) {
          const detail =
            typeof obj.detail === 'string'
              ? obj.detail
              : typeof obj.why === 'string'
                ? obj.why
                : typeof obj.reason === 'string'
                  ? obj.reason
                  : '';
          return detail && detail !== obj[k] ? `${obj[k]} — ${detail}` : String(obj[k]);
        }
      }
      return JSON.stringify(obj);
    }
    return String(value);
  }

  // ------------------------------------------------------------------ Pillar 3: Budget Enforcement

  checkBudget(): void {
    const elapsed = Date.now() - this.startedAt;
    if (this.budget.maxDurationMs !== undefined && elapsed > this.budget.maxDurationMs) {
      throw new BudgetExceededError('duration', this.budget.maxDurationMs, elapsed);
    }
    if (this.budget.maxCostUsd !== undefined && this.totalCostUsd >= this.budget.maxCostUsd) {
      throw new BudgetExceededError('cost', this.budget.maxCostUsd, this.totalCostUsd);
    }
    if (this.budget.maxTurns !== undefined && this.turns >= this.budget.maxTurns) {
      throw new BudgetExceededError('turns', this.budget.maxTurns, this.turns + 1);
    }
  }

  // ------------------------------------------------------------------ Pillar 6 & 7: checkSpec

  async checkSpec(
    specName: string,
    draft: unknown,
    opts: CheckSpecOptions = {},
  ): Promise<CheckSpecResult> {
    const spec = this.specs.get(specName);
    if (!spec) {
      throw new Error(`Unknown spec "${specName}". Register it with rt.registerSpec() first.`);
    }

    const start = Date.now();

    // 1. $0 deterministic whereFn check first
    if (spec.whereFn) {
      const ok = Boolean(spec.whereFn(draft));
      if (!ok) {
        const res: CheckSpecResult = {
          passed: false,
          reason: `Failed deterministic where constraint for spec "${specName}"`,
          costUsd: 0,
          jitHit: false,
        };
        this.trace.push({
          at: new Date().toISOString(),
          file: opts.file,
          line: opts.line,
          stepId: opts.stepId,
          kind: 'check_spec',
          target: specName,
          prompt: spec.meaning,
          refs: { ...(opts.refs ?? {}), draft },
          output: res,
          verified: false,
          cached: false,
          jitHit: false,
          costUsd: 0,
          durationMs: Date.now() - start,
        });
        return res;
      }
    }

    // 2. $0 MeaningJIT check
    if (this.enableJit) {
      const prediction = this.jit.predict(specName, draft);
      if (this.jit.shouldUse(prediction)) {
        this.jitHits++;
        const res: CheckSpecResult = {
          passed: prediction.result,
          reason: prediction.result
            ? `MeaningJIT pass (confidence=${prediction.confidence.toFixed(2)})`
            : `MeaningJIT fail (confidence=${prediction.confidence.toFixed(2)})`,
          costUsd: 0,
          jitHit: true,
        };
        this.trace.push({
          at: new Date().toISOString(),
          file: opts.file,
          line: opts.line,
          stepId: opts.stepId,
          kind: 'check_spec',
          target: specName,
          prompt: spec.meaning,
          refs: { ...(opts.refs ?? {}), draft },
          output: res,
          verified: res.passed,
          cached: false,
          jitHit: true,
          costUsd: 0,
          durationMs: Date.now() - start,
        });
        return res;
      }
    }

    // 3. Semantic verification via provider
    this.checkBudget();
    this.turns++;
    const verifyRes = await this.provider.verify({
      specName,
      meaning: spec.meaning,
      draft,
      refs: opts.refs,
    });
    const costUsd = verifyRes.costUsd ?? 0;
    this.totalCostUsd += costUsd;

    if (this.enableJit) {
      this.jit.record(specName, draft, verifyRes.passed);
    }

    const res: CheckSpecResult = {
      passed: verifyRes.passed,
      reason: verifyRes.reason ?? (verifyRes.passed ? 'Verified' : 'Verification failed'),
      costUsd,
      jitHit: false,
    };

    this.trace.push({
      at: new Date().toISOString(),
      file: opts.file,
      line: opts.line,
      stepId: opts.stepId,
      kind: 'check_spec',
      target: specName,
      prompt: spec.meaning,
      refs: { ...(opts.refs ?? {}), draft },
      output: res,
      verified: res.passed,
      cached: false,
      jitHit: false,
      costUsd,
      durationMs: Date.now() - start,
    });

    return res;
  }

  async isSpec(draft: unknown, specName: string, opts?: CheckSpecOptions): Promise<boolean> {
    const res = await this.checkSpec(specName, draft, opts);
    return res.passed;
  }

  // ------------------------------------------------------------------ Ask (All Pillars Integrated)

  private normalizeTypeName(expectedType?: string): string | undefined {
    if (!expectedType) return undefined;
    return expectedType.endsWith('?') ? expectedType.slice(0, -1).trim() : expectedType.trim();
  }

  async ask<T = unknown>(rawOpts: Omit<AskOptions, 'target' | 'prompt'> & { prompt?: string; template?: string; target?: string | Session }): Promise<T> {
    const rawPrompt = rawOpts.prompt ?? rawOpts.template ?? '';
    const refs = rawOpts.refs ?? {};
    const prompt = rawPrompt.replace(/\{([^}]+)\}/g, (m, k: string) => {
      const val = refs[k];
      if (val === undefined || val === null) return m;
      return typeof val === 'object' ? m : String(val);
    });
    const rawTarget = rawOpts.target ?? 'default';
    if (rawTarget instanceof Session) {
      return rawTarget.ask<T>(prompt, {
        stepId: rawOpts.stepId,
        refs,
        expectedType: rawOpts.expectedType,
        file: rawOpts.file,
        line: rawOpts.line,
      });
    }
    const target = rawTarget;
    const opts: AskOptions = { ...rawOpts, target, prompt };
    const start = Date.now();

    // Pillar 1: Human-in-the-loop suspend/resume
    if (target === 'human') {
      const stepId = opts.stepId ?? `human_${++this.autoStepSeq}`;
      if (await this.hasCheckpoint(this.runId, stepId)) {
        const answer = await this.checkpoints.get(this.runId, stepId);
        this.trace.push({
          at: new Date().toISOString(),
          file: opts.file,
          line: opts.line,
          stepId,
          kind: 'ask',
          target: 'human',
          prompt,
          refs,
          output: answer,
          cached: true,
          jitHit: false,
          costUsd: 0,
          durationMs: Date.now() - start,
        });
        return answer as T;
      }

      this.trace.push({
        at: new Date().toISOString(),
        file: opts.file,
        line: opts.line,
        stepId,
        kind: 'human_suspend',
        target: 'human',
        prompt,
        refs,
        output: undefined,
        cached: false,
        jitHit: false,
        costUsd: 0,
        durationMs: Date.now() - start,
      });
      throw new HumanSuspendError(this.runId, stepId, prompt, refs);
    }

    // Pillar 7: Semantic Cache lookup
    const useCache = this.enableCache && !opts.noCache;
    const cacheKey = useCache
      ? this.cache.makeKey(target, opts.prompt, opts.expectedType, refs)
      : '';

    if (useCache && this.cache.has(cacheKey)) {
      const cachedVal = this.cache.get(cacheKey);
      this.cacheHits++;
      this.trace.push({
        at: new Date().toISOString(),
        file: opts.file,
        line: opts.line,
        stepId: opts.stepId,
        kind: 'ask',
        target,
        prompt: opts.prompt,
        refs,
        output: cachedVal,
        cached: true,
        jitHit: false,
        costUsd: 0,
        durationMs: Date.now() - start,
      });
      return cachedVal as T;
    }

    const baseType = this.normalizeTypeName(opts.expectedType);
    const isRegisteredSpec = baseType !== undefined && this.specs.has(baseType);
    const isRegisteredStruct = baseType !== undefined && this.structs.has(baseType);

    // Pillar 6: Spec-verified generation with auto-retry
    if (isRegisteredSpec && baseType) {
      const maxRetries = opts.maxRetries ?? this.defaultMaxRetries;
      let lastDraft: unknown = undefined;
      let lastReason = 'Verification failed';

      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        this.checkBudget();
        this.turns++;
        const attemptStart = Date.now();
        const attemptPrompt =
          attempt === 1
            ? opts.prompt
            : `${opts.prompt}\n\n[Previous draft failed verification for "${baseType}": ${lastReason}. Please fix and try again.]`;

        const res = await this.provider.ask({
          target,
          prompt: attemptPrompt,
          refs,
          expectedType: opts.expectedType,
        });
        const costUsd = res.costUsd ?? 0;
        this.totalCostUsd += costUsd;
        lastDraft = res.output;

        const check = await this.checkSpec(baseType, lastDraft, {
          refs,
          stepId: opts.stepId,
          file: opts.file,
          line: opts.line,
        });

        this.trace.push({
          at: new Date().toISOString(),
          file: opts.file,
          line: opts.line,
          stepId: opts.stepId,
          kind: 'ask',
          target,
          prompt: attemptPrompt,
          refs,
          output: lastDraft,
          verified: check.passed,
          cached: false,
          jitHit: check.jitHit,
          costUsd,
          durationMs: Date.now() - attemptStart,
        });

        if (check.passed) {
          if (useCache) {
            this.cache.set(cacheKey, lastDraft);
          }
          return lastDraft as T;
        }
        lastReason = check.reason;
      }

      throw new VerifyFailError(baseType, lastReason, lastDraft, maxRetries + 1);
    }

    // Standard model ask (with optional Pillar 6 Struct Shape Repair)
    const structSchema = isRegisteredStruct && baseType ? this.structs.get(baseType) : undefined;
    this.checkBudget();
    this.turns++;
    const res = await this.provider.ask({
      target,
      prompt: opts.prompt,
      refs,
      expectedType: opts.expectedType,
      structSchema,
    });
    const costUsd = res.costUsd ?? 0;
    this.totalCostUsd += costUsd;

    let finalOutput: unknown = res.output;
    let totalAskCost = costUsd;
    if (isRegisteredStruct && baseType) {
      finalOutput = repairStructValue(res.output, baseType, this.structs);
      if (finalOutput === null && structSchema && structSchema.length > 0 && !opts.expectedType?.endsWith('?')) {
        // Pillar 6: 1-shot automatic shape repair retry for non-nullable structs
        const schemaDesc = structSchema
          .map((f) => `"${f.name}": ${f.type}${f.optional ? ' (optional)' : ''}`)
          .join(', ');
        this.checkBudget();
        this.turns++;
        const repairRes = await this.provider.ask({
          target,
          prompt: `${opts.prompt}\n\n[Shape repair: your previous response did not match struct ${baseType}. Return ONLY a valid JSON object matching { ${schemaDesc} } with ALL required fields populated. Do NOT return null.]`,
          refs,
          expectedType: opts.expectedType,
          structSchema,
        });
        const repairCost = repairRes.costUsd ?? 0;
        this.totalCostUsd += repairCost;
        totalAskCost += repairCost;
        finalOutput = repairStructValue(repairRes.output, baseType, this.structs);
      }
    }

    this.trace.push({
      at: new Date().toISOString(),
      file: opts.file,
      line: opts.line,
      stepId: opts.stepId,
      kind: 'ask',
      target,
      prompt: opts.prompt,
      refs,
      output: finalOutput,
      cached: false,
      jitHit: false,
      costUsd,
      durationMs: Date.now() - start,
    });

    if (useCache) {
      this.cache.set(cacheKey, finalOutput);
    }

    return finalOutput as T;
  }

  /**
   * Internal helper used by `Session.ask()` so session turns share runtime budgets,
   * tracing, struct repair, and spec verification cleanly.
   */
  async _executeSessionAsk(req: {
    tier: string;
    prompt: string;
    refs?: Record<string, unknown>;
    expectedType?: string;
    messages: ModelMessage[];
    tools: SessionTool[];
    stepId?: string;
    file?: string;
    line?: number;
    maxRetries?: number;
    checkExtraBudget?: () => void;
  }): Promise<{ output: unknown; costUsd: number }> {
    const start = Date.now();
    const refs = req.refs ?? {};
    const baseType = this.normalizeTypeName(req.expectedType);
    const isRegisteredSpec = baseType !== undefined && this.specs.has(baseType);
    const isRegisteredStruct = baseType !== undefined && this.structs.has(baseType);

    if (isRegisteredSpec && baseType) {
      const maxRetries = req.maxRetries ?? this.defaultMaxRetries;
      let lastDraft: unknown = undefined;
      let lastReason = 'Verification failed';
      let totalAttemptCost = 0;

      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        req.checkExtraBudget?.();
        this.checkBudget();
        this.turns++;
        const attemptStart = Date.now();
        const attemptPrompt =
          attempt === 1
            ? req.prompt
            : `${req.prompt}\n\n[Previous draft failed verification for "${baseType}": ${lastReason}. Please fix and try again.]`;

        const res = await this.provider.ask({
          target: req.tier,
          prompt: attemptPrompt,
          refs,
          expectedType: req.expectedType,
          messages: req.messages,
          tools: req.tools,
        });
        const costUsd = res.costUsd ?? 0;
        this.totalCostUsd += costUsd;
        totalAttemptCost += costUsd;
        lastDraft = res.output;

        const check = await this.checkSpec(baseType, lastDraft, {
          refs,
          stepId: req.stepId,
          file: req.file,
          line: req.line,
        });

        this.trace.push({
          at: new Date().toISOString(),
          file: req.file,
          line: req.line,
          stepId: req.stepId,
          kind: 'session_ask',
          target: req.tier,
          prompt: attemptPrompt,
          refs,
          output: lastDraft,
          verified: check.passed,
          cached: false,
          jitHit: check.jitHit,
          costUsd,
          durationMs: Date.now() - attemptStart,
        });

        if (check.passed) {
          return { output: lastDraft, costUsd: totalAttemptCost };
        }
        lastReason = check.reason;
      }

      throw new VerifyFailError(baseType, lastReason, lastDraft, maxRetries + 1);
    }

    req.checkExtraBudget?.();
    this.checkBudget();
    this.turns++;
    const structSchema = isRegisteredStruct && baseType ? this.structs.get(baseType) : undefined;
    const res = await this.provider.ask({
      target: req.tier,
      prompt: req.prompt,
      refs,
      expectedType: req.expectedType,
      structSchema,
      messages: req.messages,
      tools: req.tools,
    });
    const costUsd = res.costUsd ?? 0;
    this.totalCostUsd += costUsd;

    let finalOutput: unknown = res.output;
    if (isRegisteredStruct && baseType) {
      finalOutput = repairStructValue(res.output, baseType, this.structs);
    }

    this.trace.push({
      at: new Date().toISOString(),
      file: req.file,
      line: req.line,
      stepId: req.stepId,
      kind: 'session_ask',
      target: req.tier,
      prompt: req.prompt,
      refs,
      output: finalOutput,
      cached: false,
      jitHit: false,
      costUsd,
      durationMs: Date.now() - start,
    });

    return { output: finalOutput, costUsd };
  }

  // ------------------------------------------------------------------ Sessions & Concurrency (go)

  createSession(opts: SessionOptions = {}): Session {
    return new Session(this, opts);
  }

  session(opts: SessionOptions = {}): Session {
    return this.createSession(opts);
  }

  spawn<T>(fn: () => Promise<T> | T): Promise<T> {
    const task = Promise.resolve().then(() => fn());
    // Prevent unhandledRejection warnings if task rejects before waitAll() is awaited
    task.catch(() => {});
    this.spawnedTasks.push(task);
    return task;
  }

  async waitAll(): Promise<void> {
    while (this.spawnedTasks.length > 0) {
      const batch = this.spawnedTasks.splice(0, this.spawnedTasks.length);
      await Promise.all(batch);
    }
  }

  // ------------------------------------------------------------------ Telemetry

  stats(): RuntimeStats {
    return {
      totalCostUsd: this.totalCostUsd,
      turns: this.turns,
      cacheHits: this.cacheHits,
      jitHits: this.jitHits,
      writeSteps: this.writeStepsCount,
      traceCount: this.trace.length,
    };
  }
}

// ============================================================================
// 9. Active Runtime (used by compiled `.mjs` modules)
// ============================================================================

interface ActiveRuntime {
  rt?: RufusRuntime;
  env: Record<string, unknown>;
}

interface ActiveRuntimeState {
  fallback: ActiveRuntime;
  scoped: AsyncLocalStorage<ActiveRuntime>;
}

/** Kept on `globalThis` so every loaded copy of this file shares one active runtime. */
function activeState(): ActiveRuntimeState {
  const key = Symbol.for('rufus.rf.activeRuntime');
  const holder = globalThis as { [key: symbol]: ActiveRuntimeState | undefined };
  return (holder[key] ??= { fallback: { env: {} }, scoped: new AsyncLocalStorage() });
}

function activeEntry(): ActiveRuntime {
  const state = activeState();
  return state.scoped.getStore() ?? state.fallback;
}

/**
 * Set the process-wide runtime (and host tool `env`) used by compiled `.rf` modules.
 * Pass `undefined` to clear it. For concurrent runs, prefer `runWithRuntime`.
 */
export function setRuntime(rt: RufusRuntime | undefined, env: Record<string, unknown> = {}): void {
  activeState().fallback = { rt, env };
}

/** Run `fn` (including everything it awaits) against `rt`, isolated from other runs. */
export function runWithRuntime<T>(
  rt: RufusRuntime,
  fn: () => T,
  env: Record<string, unknown> = activeEntry().env,
): T {
  return activeState().scoped.run({ rt, env }, fn);
}

export function getActiveRuntime(): RufusRuntime {
  const { rt } = activeEntry();
  if (!rt) {
    throw new Error('No active Rufus runtime. Call setRuntime(rt) or runWithRuntime(rt, fn) first.');
  }
  return rt;
}

export function getActiveEnv(): Record<string, unknown> {
  return activeEntry().env;
}

/** Late-bound reference to a host tool (`calendar`, `owner`, ...) resolved from the active env. */
export function envRef(name: string): any {
  const lookup = (): any => {
    const value = getActiveEnv()[name];
    if (value === undefined) {
      throw new Error(`Host tool "${name}" is not available. Pass it via setRuntime(rt, env).`);
    }
    return value;
  };
  return new Proxy(function () {}, {
    apply: (_target, _thisArg, args) => lookup()(...args),
    get: (_target, prop) => {
      if ((prop === 'then' || typeof prop === 'symbol') && getActiveEnv()[name] === undefined) {
        return undefined;
      }
      const host = lookup();
      const value = host[prop];
      return typeof value === 'function' ? value.bind(host) : value;
    },
  });
}
