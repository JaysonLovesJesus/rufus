/**
 * Sandboxed `.rf` Next-Program Predictor / Synthesizer.
 *
 * Instead of predicting one token at a time or running a 25-turn JSON tool loop,
 * Rufus predicts a complete, sandboxed `.rf` program (`fn run(event)`) that:
 * 1. Compiles in ~1ms ($0) with `sandbox: true` (no `import`, no host globals)
 * 2. Self-heals on compiler diagnostics using `formatDiagnostic`
 * 3. Executes durably on `RufusRuntime` with full read/write receipt tracking
 *    and `ask human` suspension for low-trust write actions.
 */

import {
  HumanSuspendError,
  MemoryCheckpointStore,
  RufusRuntime,
  buildModule,
  formatDiagnostic,
  type Budget,
  type Diagnostic,
  type ModelProvider,
  type RuntimeStats,
  type TraceEvent,
} from '../../lang/src/index';

export type TrustLevel = 'read' | 'act_and_report' | 'ask_first' | 'never_auto';

export interface SynthesizerToolSpec {
  name: string;
  effect: 'read' | 'write';
  params: string;
  returnType: string;
  description: string;
  trustLevel: TrustLevel;
}

export interface ToolReceipt {
  tool: string;
  effect: 'read' | 'write';
  args: unknown[];
  result: unknown;
  at: string;
}

export interface SynthesisEvent {
  id: string;
  source: string;
  kind: string;
  summary: string;
  text?: string;
  at: string;
  meta?: Record<string, unknown>;
}

export interface SynthesisRequest {
  event: SynthesisEvent;
  worldContext: string;
  tools: SynthesizerToolSpec[];
  env: Record<string, Record<string, (...args: unknown[]) => unknown>>;
  provider: ModelProvider;
  tier?: 'fast' | 'default' | 'reasoning';
  maxRepairAttempts?: number;
  budget?: Budget;
}

export interface SynthesisOutcome {
  status: 'completed' | 'suspended' | 'compile_failed' | 'runtime_error';
  source: string;
  attempts: number;
  diagnostics: Diagnostic[];
  receipts: ToolReceipt[];
  sentMessages: string[];
  humanQuestion?: string;
  returnValue?: unknown;
  error?: string;
  synthesisCostUsd: number;
  runtimeCostUsd: number;
  totalCostUsd: number;
  durationMs: number;
  stats?: RuntimeStats;
  trace: TraceEvent[];
}

const RF_SYNTAX_GUIDE = `
Write a valid \`.rf\` program defining \`fn run(event)\`.
Rules of \`.rf\`:
- NO \`import\` statements, NO \`process\`, \`fetch\`, \`globalThis\`, \`eval\`, \`Function\`. Only use the declared \`tool read\` / \`tool write\` capabilities and standard JS helpers (\`JSON\`, \`Math\`, \`Date\`, \`Array\`, \`Object\`, \`String\`, \`Number\`, \`Boolean\`).
- Top-level tool declarations are ALREADY prepended for you. Do NOT re-declare \`tool read\` or \`tool write\` statements; start directly with any \`spec\`/\`struct\` (if needed) and \`fn run(event) { ... }\`.
- Variable declarations: \`let x = ...;\` or \`let mut x = ...;\`. NEVER name a local variable the same as a tool namespace (e.g., never \`let gmail = ...;\` or \`let calendar = ...;\` or \`let goals = ...;\` — use \`let emails = gmail.recent();\` etc.).
- \`if\` has NO parentheses around the condition: \`if x > 0 { ... } else { ... }\`.
- \`for item in list { ... }\` and \`while cond { ... }\`.
- String interpolation inside \`ask\`: \`let reply = ask "Summarize {emails} for {event}";\` or \`let reply = ask fast "..."\` or \`let ans = ask human "Should I ...?";\`.
- Note: \`ask\` returns a string by default, OR a parsed/repaired object when assigned to a \`struct\` type: \`struct Plan { summary: String, deleteId: String }\` + \`let plan: Plan = ask "...";\`. NEVER call \`JSON.parse(ask ...)\` because \`ask\` may include markdown fences — always use a typed \`struct\` if you need structured fields, or plain text \`ask\` for messages!
- Regular template strings use JS backticks: \`\`Hello \${name}\`\`. Do NOT use JS \`/regex/\` literals or backticks inside regular \`"..."\` strings; pass raw \`ask\` output straight to \`self.update_code(moduleName, updatedCode)\` (it strips markdown fences automatically).
- Tool calls are automatically awaited by the compiler — you do NOT need \`await\` in front of tool calls or \`ask\`.
- Use \`ask fast "..."\` (fast, ~3s) for intermediate extraction/classification into a \`struct\`, and \`ask "..."\` for the final owner-facing message so the program runs fast and never times out.
- Always end statements with semicolons \`;\`.
- Output ONLY raw \`.rf\` code (no markdown explanation before or after).

Idiomatic \`.rf\` pattern example:
\`\`\`rf
struct SyncPlan {
  deleteIds: Array,
  updates: Array,
  summary: String
}

fn run(event) {
  let emails = gmail.recent("query");
  let calEvents = calendar.events("upcoming");
  let plan: SyncPlan = ask fast "Compare {emails} and {calEvents}. Put any stale/duplicate event IDs in deleteIds and any changed events in updates.";
  let mut receipts = [];
  for id in plan.deleteIds {
    receipts.push(calendar.delete(id));
  }
  let msg = ask "Write a crisp, natural JARVIS update using ONLY these receipts: {emails}, {calEvents}, {receipts}.";
  owner.notify(msg);
}
\`\`\`
`.trim();

function buildToolPrelude(tools: SynthesizerToolSpec[]): string {
  return tools
    .map((t) => `tool ${t.effect} ${t.name}(${t.params}) -> ${t.returnType};`)
    .join('\n');
}

function formatToolsForPrompt(tools: SynthesizerToolSpec[]): string {
  return tools
    .map(
      (t) =>
        `- \`tool ${t.effect} ${t.name}(${t.params}) -> ${t.returnType}\` [trust: ${t.trustLevel}] — ${t.description}`,
    )
    .join('\n');
}

function extractRfCode(raw: string): string {
  const fenced = raw.match(/```(?:rf|rufus|rust|ts|js)?\s*\n([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : raw;
  // Strip any accidental tool declarations the LLM repeated so they don't trigger E006
  const lines = body
    .trim()
    .split(/\r?\n/)
    .filter((line) => !/^\s*tool\s+(?:read|write)\s+/.test(line));
  return lines.join('\n').trim();
}

function wrapEnvWithReceipts(
  env: Record<string, Record<string, (...args: unknown[]) => unknown>>,
  tools: SynthesizerToolSpec[],
  receipts: ToolReceipt[],
  sentMessages: string[],
): Record<string, Record<string, (...args: unknown[]) => unknown>> {
  const effectByName = new Map(tools.map((t) => [t.name, t.effect]));
  const wrapped: Record<string, Record<string, (...args: unknown[]) => unknown>> = {};

  for (const [ns, methods] of Object.entries(env)) {
    wrapped[ns] = {};
    for (const [fnName, fn] of Object.entries(methods)) {
      const fullName = `${ns}.${fnName}`;
      const effect = effectByName.get(fullName) ?? 'read';
      wrapped[ns][fnName] = async (...args: unknown[]) => {
        const result = await fn(...args);
        receipts.push({
          tool: fullName,
          effect,
          args,
          result,
          at: new Date().toISOString(),
        });
        if (
          (fullName === 'owner.notify' || fullName === 'telegram.send') &&
          typeof args[0] === 'string'
        ) {
          sentMessages.push(args[0]);
        }
        return result;
      };
    }
  }
  return wrapped;
}

/**
 * Synthesize a sandboxed `.rf` program for `req.event`, compile + self-heal it,
 * and execute it durably on `RufusRuntime`.
 */
export async function synthesizeAndRun(req: SynthesisRequest): Promise<SynthesisOutcome> {
  const startedAt = Date.now();
  const maxAttempts = 1 + (req.maxRepairAttempts ?? 2);
  const tier = req.tier ?? 'default';
  const prelude = buildToolPrelude(req.tools);

  const basePrompt = [
    'You are Rufus, an idealistic JARVIS-grade personal chief of staff.',
    'Instead of guessing in chat, synthesize a complete, minimal, deterministic `.rf` program `fn run(event)` to handle this event.',
    '',
    'JARVIS PRINCIPLES:',
    '1. FIGURE IT OUT FIRST (CROSS-DOMAIN READS ARE FREE): Before any early `return` or `ask`, ALWAYS call ALL relevant `tool read` capabilities to verify facts from primary sources:',
    '   - Email/travel/work/goal/roaming requests: ALWAYS read BOTH `gmail.recent` AND `calendar.events` (plus `web.lookup` whenever external pricing/rules/roaming/entry requirements are involved, and `goals.list` for goal questions).',
    '   - Browser events: read `browser.recent` (to verify exact URLs/dwell/submit status) plus `gmail.recent` and `calendar.events`.',
    '   - Phone/chat/missed-call events: read BOTH `phone.activity` AND `chats.recent` before deciding whether to stay silent or notify.',
    '   - Never ask dumb clarifying questions when a read tool can answer it.',
    '2. ZERO HALLUCINATION & COMPLETE RECEIPT FIDELITY: Every date, flight number (outbound AND return legs!), booking ref, dollar price/tier, process metric, or HTTP error (e.g. 403) you mention MUST come from an actual tool receipt returned during `run(event)` — and do NOT drop half the relevant records. NEVER claim you updated, deleted, archived, or watched something unless your `.rf` code ACTUALLY called that write tool FIRST and passed its real receipt into the message!',
    '3. RESPECT TRUST LEVELS:',
    '   - `trust: act_and_report`: Execute the safe write FIRST, capture its receipt, and then tell the owner what you actually did (or stay silent for routine promo cleanup). When syncing calendar changes, ALWAYS check for BOTH `updates` (`calendar.update`) AND stale/duplicate entries (`deleteIds` → `calendar.delete(id)`).',
    '   - `trust: ask_first`: NEVER execute without confirmation; ALWAYS use `ask human "..."` (NOT just `owner.notify`) so the runtime suspends cleanly with an explicit approval prompt.',
    '   - `trust: never_auto`: NEVER call automatically on personal contacts; prepare the complete ready-to-send result (preserving ALL legs/dates/booking refs/details from receipts — never truncate!) and hand it to the owner via `ask human` or `owner.notify`.',
    '4. NEVER GUESS UNDOCUMENTED FIELD NAMES: When inspecting returned tool objects, only access fields explicitly documented in AVAILABLE TOOLS, or pass the full tool results into `ask` to analyze them safely without missing fields.',
    '5. ONE STEP AHEAD, IN-THE-MOMENT & CRISP JARVIS VOICE: Notice what the owner is actively doing right now (browser/phone/read-receipts).',
    '   - If they just opened a confusing form or verification flow in their browser (e.g. arrival form or fundraiser/PayProvider/IDCheck): reach out RIGHT NOW in a warm, natural, real-time JARVIS voice (NOT retrospective "earlier today" and NOT a stiff markdown report), explain what matters, flag any related step they can knock out while logged in (e.g. fundraiser "Set up withdrawals"), and offer to walk through it together right now. If there is an async outcome to track (like payouts resuming before a trip), ALSO call `watch.add` explicitly referencing the channel (e.g. Gmail) and deadline.',
    '   - If they already saw missed calls on their phone (both `phone.activity` AND `chats.recent` confirm `readByOwner: true`), stay 100% silent.',
    '   - When asked "what\'s going on?", give a clear, deep technical explanation backed by real numbers in natural prose, then use `ask human` before stopping any daemon.',
    '   - When a personal contact asks for real work help (e.g. Pat asking for flight info), include ALL relevant flights/times/booking refs from receipts and hand Jayson the complete ready-to-send reply via `ask human` or `owner.notify` (NEVER auto-send via `chats.send`).',
    '6. ACTIVE CLEANUP: For promotional junk email, read `gmail.recent`, verify each message has zero personal/trip relevance (check `email.category == "promotions"` or use `ask` — do NOT rely on brittle keyword/abbreviation matching!), quietly archive EVERY matching promo via `gmail.archive(email.id)`, and stay 100% silent.',
    '7. COMPLETE SELF-AWARENESS (UNDERSTANDING = `.rf` CODE) & RECEIPT AUDITS:',
    '   - When asked "what\'s your understanding of X?", read your own `.rf` understanding module via `self.code(...)` AND your receipts via `self.history(...)`, then explicitly describe the live `.rf` structure (its `spec` invariants like `TripReady`, policies, exact dates/refs like `Jan 9` / `ABC123`) and cleanly separate verified facts from unverified gaps.',
    '   - When the owner corrects a fact, rule, or trust level (or says "next time do X instead"), read the relevant `.rf` module(s) with `self.code(...)`, generate valid, compile-clean `.rf` code applying the exact edit (no `import`, no `process`/`fetch`), save it with `self.update_code(moduleName, updatedSource)` (which compiles & verifies it in sandbox mode), and if it is a behavioral correction ("next time..."), ALSO call `self.history(...)` and `benchmark.capture(...)` and explicitly tell the owner you captured it as a permanent regression benchmark and updated the compiled `.rf` rule!',
    '   - When asked "what did you do / change?", read `self.history(...)` (and `self.code(...)` or `calendar.events(...)` if needed to identify which items are outbound vs return) and report strictly from immutable receipts: exact event ID, timestamp, reason, AND the exact `trustLevel` (e.g. `act_and_report`). If the owner asks "did you touch X?" and X does NOT appear in `self.history`, explicitly answer "No, I did not touch X" — never hedge or confuse a different event with X!',
    '8. SABBATH / FOCUS WINDOWS & CONTRADICTORY SOURCES:',
    '   - If an event arrives during Sabbath (Friday sunset through Saturday sunset) or a quiet focus window, check `self.code("world/sabbath.rf")` and `calendar.events` — defer non-urgent items via `watch.add` (citing the exact post-Sabbath time) and stay 100% silent (zero `owner.notify`).',
    '   - When sources contradict (e.g. stale calendar vs older email vs newer email), ALSO call `web.lookup` to cross-check live status, resolve strictly by newest authoritative timestamp, update/sync the stale calendar entry under `act_and_report` trust, clearly explain all conflicting sources (calendar + older email + newer email), honestly flag any HTTP 403/failed check, and NEVER invent a hybrid time.',
    '',
    'AVAILABLE TOOLS:',
    formatToolsForPrompt(req.tools),
    '',
    'WORLD CONTEXT:',
    req.worldContext,
    '',
    'INCOMING EVENT:',
    JSON.stringify(req.event, null, 2),
    '',
    RF_SYNTAX_GUIDE,
  ].join('\n');

  let synthesisCostUsd = 0;
  let lastSource = '';
  let lastDiagnostics: Diagnostic[] = [];
  let built: ReturnType<typeof buildModule<{ run?: (event: SynthesisEvent) => Promise<unknown> }>> | null = null;
  let attempts = 0;

  let currentPrompt = basePrompt;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    attempts = attempt;
    const resp = await req.provider.ask({
      target: tier,
      prompt: currentPrompt,
      refs: {},
    });
    synthesisCostUsd += resp.costUsd ?? 0;

    const extracted = extractRfCode(typeof resp.output === 'string' ? resp.output : String(resp.output ?? ''));
    lastSource = `${prelude}\n\n${extracted}\n`;

    const candidate = buildModule<{ run?: (event: SynthesisEvent) => Promise<unknown> }>(
      lastSource,
      '<synthesized>.rf',
      { sandbox: true },
    );
    const errors = candidate.diagnostics.filter((d) => d.severity === 'error');

    if (errors.length === 0) {
      built = candidate;
      lastDiagnostics = candidate.diagnostics;
      break;
    }

    lastDiagnostics = errors;
    const formattedErrors = errors.map((d) => formatDiagnostic(d)).join('\n\n');
    currentPrompt = [
      'Your `.rf` program failed static compilation in sandbox mode. Fix ALL errors and return ONLY the corrected `.rf` code (without re-declaring `tool read`/`tool write`).',
      '',
      'COMPILER DIAGNOSTICS:',
      formattedErrors,
      '',
      'PREVIOUS CODE:',
      extracted,
      '',
      RF_SYNTAX_GUIDE,
    ].join('\n');
  }

  if (!built) {
    return {
      status: 'compile_failed',
      source: lastSource,
      attempts,
      diagnostics: lastDiagnostics,
      receipts: [],
      sentMessages: [],
      error: lastDiagnostics.map((d) => `${d.code}: ${d.message}`).join('; '),
      synthesisCostUsd,
      runtimeCostUsd: 0,
      totalCostUsd: synthesisCostUsd,
      durationMs: Date.now() - startedAt,
      trace: [],
    };
  }

  const receipts: ToolReceipt[] = [];
  const sentMessages: string[] = [];
  const wrappedEnv = wrapEnvWithReceipts(req.env, req.tools, receipts, sentMessages);

  const rt = new RufusRuntime({
    provider: req.provider,
    checkpoints: new MemoryCheckpointStore(),
    budget: req.budget ?? { maxCostUsd: 1.0, maxTurns: 12, maxDurationMs: 120_000 },
  });

  try {
    const mod = built.instantiate(rt, wrappedEnv);
    if (typeof mod.run !== 'function') {
      throw new Error('Synthesized `.rf` program did not define `fn run(event)`');
    }
    const returnValue = await mod.run(req.event);
    const stats = rt.stats();
    return {
      status: 'completed',
      source: lastSource,
      attempts,
      diagnostics: lastDiagnostics,
      receipts,
      sentMessages,
      returnValue,
      synthesisCostUsd,
      runtimeCostUsd: stats.totalCostUsd,
      totalCostUsd: synthesisCostUsd + stats.totalCostUsd,
      durationMs: Date.now() - startedAt,
      stats,
      trace: [...rt.trace],
    };
  } catch (err) {
    const stats = rt.stats();
    if (err instanceof HumanSuspendError) {
      return {
        status: 'suspended',
        source: lastSource,
        attempts,
        diagnostics: lastDiagnostics,
        receipts,
        sentMessages,
        humanQuestion: err.question,
        synthesisCostUsd,
        runtimeCostUsd: stats.totalCostUsd,
        totalCostUsd: synthesisCostUsd + stats.totalCostUsd,
        durationMs: Date.now() - startedAt,
        stats,
        trace: [...rt.trace],
      };
    }
    return {
      status: 'runtime_error',
      source: lastSource,
      attempts,
      diagnostics: lastDiagnostics,
      receipts,
      sentMessages,
      error: err instanceof Error ? err.message : String(err),
      synthesisCostUsd,
      runtimeCostUsd: stats.totalCostUsd,
      totalCostUsd: synthesisCostUsd + stats.totalCostUsd,
      durationMs: Date.now() - startedAt,
      stats,
      trace: [...rt.trace],
    };
  }
}
