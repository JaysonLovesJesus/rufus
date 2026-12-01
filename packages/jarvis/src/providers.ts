import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Log } from './log.ts';
import { openStore } from './store.ts';
import { keepStart, readClaudeLimits, readCodexUsage, readyAt, resetIsDue, usable, useCodexReset, type Limit, type Reset, type Usage } from './usage.ts';

export interface Answer {
  text: string;
  input?: number;
  output?: number;
  limits?: Limit[];
}

/** Any AI. It gets a prompt and returns text. */
export interface Model {
  name: string;
  ask(prompt: string, signal: AbortSignal): Promise<Answer>;
  /** Check the limits without using AI. */
  limits?(signal: AbortSignal): Promise<Usage>;
  /** Use one reset and return what happened. */
  useReset?(id: string, signal: AbortSignal): Promise<string>;
  /**
   * 'shown' means Rufus can see the limits. 'none' means there aren't any, like AI running on this Mac.
   * 'hidden' means he can't see them, so he only uses it to answer the owner.
   */
  cost: 'shown' | 'none' | 'hidden';
}

const system = 'Follow the message you are given.';

/** Run a program in an empty folder. The prompt goes in and the answer comes out. */
async function ask(name: string, file: string, argsFor: (directory: string) => Promise<string[]> | string[],
  prompt: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'rufus-ai-'));
  try {
    const args = await argsFor(directory);
    return await new Promise<string>((resolve, reject) => {
      const child = execFile(file, args, { cwd: directory, env, signal, maxBuffer: 4_000_000 }, (error, output, stderr) => {
        if (!error) return resolve(output);
        if (signal.aborted) return reject(signal.reason);
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return reject(new Error(`${name} isn't installed.`));
        // Don't save the AI's error text, because it could include private details.
        reject(new Error(/usage limit|rate.?limit|hit your limit|quota/i.test(stderr + output) ? `${name} hit its limit.` : `${name} failed.`));
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(prompt);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const lines = (text: string) => text.split('\n').filter(Boolean).map(line => JSON.parse(line));

function codex(file: string): Model {
  return {
    name: 'codex-cli', cost: 'shown',
    limits: signal => readCodexUsage(file, signal),
    useReset: (id, signal) => useCodexReset(file, id, signal),
    async ask(prompt, signal) {
      const output = await ask('Codex', file, async directory => {
        // Replace Codex's coding instructions and leave out its skills and other instructions. It still adds a list of tools.
        const base = join(directory, 'instructions.md');
        await writeFile(base, system + '\n', { mode: 0o600 });
        return [
          'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--sandbox', 'read-only', '--json',
          '-c', 'web_search="disabled"', '-c', 'mcp_servers={}', '-c', 'model_instructions_file=' + JSON.stringify(base),
          ...['skills.include_instructions', 'include_permissions_instructions', 'include_collaboration_mode_instructions',
            'include_environment_context', 'include_apps_instructions', 'agents.enabled'].flatMap(key => ['-c', key + '=false']),
          ...['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'multi_agent', 'goals', 'in_app_browser']
            .flatMap(feature => ['--disable', feature]), '-',
        ];
      }, prompt, process.env, signal);
      const events = lines(output);
      const done = events.find(event => event.type === 'turn.completed');
      const items = events.filter(event => event.type === 'item.completed').map(event => event.item);
      const text = items.filter(item => item.type === 'agent_message').at(-1)?.text;
      if (!done || typeof text !== 'string' || items.some(item => !['agent_message', 'reasoning'].includes(item.type))) throw new Error("Codex didn't give an answer.");
      return { text, input: done.usage?.input_tokens, output: done.usage?.output_tokens };
    },
  };
}

function claude(file: string, account: string | undefined): Model {
  return {
    name: 'claude-cli', cost: 'shown',
    async ask(prompt, signal) {
      const args = ['-p', '--safe-mode', '--system-prompt', system, '--tools', '', '--setting-sources', '', '--strict-mcp-config',
        '--disable-slash-commands', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--model', 'sonnet', '--effort', 'medium'];
      // Leave out API keys, so this always uses the subscription.
      const env = { HOME: homedir(), USER: process.env.USER, PATH: process.env.PATH, ...(account ? { CLAUDE_CONFIG_DIR: account } : {}) };
      const events = lines(await ask('Claude', file, () => args, prompt, env, signal));
      const result = events.find(event => event.type === 'result');
      if (!result || result.is_error || typeof result.result !== 'string') {
        throw new Error(/limit/i.test(String(result?.result)) ? 'Claude hit its limit.' : "Claude didn't give an answer.");
      }
      const { input_tokens = 0, cache_creation_input_tokens = 0, cache_read_input_tokens = 0, output_tokens } = result.usage ?? {};
      return {
        text: result.result, input: input_tokens + cache_creation_input_tokens + cache_read_input_tokens, output: output_tokens,
        limits: readClaudeLimits(events.filter(event => event.type === 'rate_limit_event').at(-1)?.rate_limit_info),
      };
    },
  };
}

/** Any program that reads a prompt from standard input and prints the answer, like AI running on this Mac. */
function program(file: string): Model {
  return {
    name: 'command', cost: 'none',
    ask: async (prompt, signal) => ({ text: await ask('The AI program', file, () => [], prompt, process.env, signal) }),
  };
}

const apis = {
  claude: (prompt: string, key: string, model = 'claude-sonnet-5-5') => ({
    url: 'https://api.anthropic.com/v1/messages', headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    body: { model, max_tokens: 8192, system, messages: [{ role: 'user', content: prompt }] },
    read: (r: any) => r.stop_reason === 'end_turn' && { text: r.content?.map((part: any) => part.text ?? '').join(''), input: r.usage?.input_tokens, output: r.usage?.output_tokens },
  }),
  codex: (prompt: string, key: string, model = 'gpt-6.2-sol') => ({
    url: 'https://api.openai.com/v1/responses', headers: { authorization: `Bearer ${key}` },
    body: { model, instructions: system, input: prompt, store: false },
    read: (r: any) => r.status === 'completed' && {
      text: r.output?.flatMap((item: any) => item.type === 'message' ? item.content ?? [] : []).map((part: any) => part.text ?? '').join(''),
      input: r.usage?.input_tokens, output: r.usage?.output_tokens,
    },
  }),
  gemini: (prompt: string, key: string, model = 'gemini-2.5-flash') => ({
    url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, headers: { 'x-goog-api-key': key },
    body: { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: 'user', parts: [{ text: prompt }] }] },
    read: (r: any) => r.candidates?.[0]?.finishReason === 'STOP' && {
      text: r.candidates[0].content?.parts?.filter((part: any) => !part.thought).map((part: any) => part.text ?? '').join(''),
      input: r.usageMetadata?.promptTokenCount, output: r.usageMetadata?.candidatesTokenCount,
    },
  }),
};

function api(name: keyof typeof apis): Model {
  return {
    name, cost: 'hidden',
    async ask(prompt, signal) {
      const key = process.env[`JARVIS_${name.toUpperCase()}_API_KEY`]?.trim();
      if (!key) throw new Error(`Set JARVIS_${name.toUpperCase()}_API_KEY to use ${name}.`);
      const { url, headers, body, read } = apis[name](prompt, key, process.env[`JARVIS_${name.toUpperCase()}_MODEL`]?.trim() || undefined);
      const response = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), redirect: 'error', signal,
      });
      if (!response.ok) throw new Error(response.status === 429 ? `${name} hit its limit.` : `${name} failed (HTTP ${response.status}).`);
      const answer = read(await response.json());
      if (!answer || !answer.text) throw new Error(`${name} didn't give an answer.`);
      return answer;
    },
  };
}

/** The AI to use, in order, separated by commas. */
export function createModels(names: string, accounts: { codexBin?: string; claudeDir?: string } = {}): Model[] {
  return names.split(',').map(name => name.trim()).map(name => {
    if (name === 'codex-cli') return codex(accounts.codexBin ?? 'codex');
    if (name === 'claude-cli') return claude('claude', accounts.claudeDir);
    if (name === 'claude' || name === 'codex' || name === 'gemini') return api(name);
    if (name.startsWith('command:/')) return program(name.slice('command:'.length));
    throw new Error(`Unknown AI: ${name}. Choose codex-cli, claude-cli, codex, claude, gemini or command:/full/path.`);
  });
}

/** Read the JSON in an AI's answer. */
export function readJson(text: string): unknown {
  try {
    return JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new Error("AI didn't return valid JSON.");
  }
}

/** Use the first AI that works and keep track of how much is used. */
export function openAI(directory: string, models: Model[], log: Log, now: () => number = Date.now,
  /** Resets the owner said not to use. */ denied: () => string[] = () => []) {
  const store = openStore<Record<string, Limit[]>>(directory, 'limits', () => ({}));
  const saved = store.read();
  const limits = new Map(models.map(model => [model, saved[model.name] ?? []]));
  const resets = new Map<Model, Reset[]>();
  const resetsFor = (model: Model) => {
    const no = denied();
    return model.useReset ? usable(resets.get(model) ?? [], now()).filter(({ id }) => !no.includes(id)) : [];
  };
  function save(model: Model, latest: Limit[]) {
    const kept = keepStart(latest, limits.get(model) ?? [], now(), resetsFor(model).length > 0);
    limits.set(model, kept);
    store.change(all => Object.assign(all, { [model.name]: kept }));
  }
  const failures = new Map<Model, { count: number; until: number }>();
  let checked = -Infinity;

  /** Check limits without using AI. They're checked at most once a minute. */
  async function check(signal: AbortSignal) {
    if (now() - checked < 60_000) return;
    checked = now();
    await Promise.all(models.map(async model => {
      try {
        if (!model.limits) return;
        const usage = await model.limits(signal);
        resets.set(model, usage.resets ?? []);
        save(model, usage.limits);
      } catch {
        signal.throwIfAborted();
        // Use the last limits he saw. If he hasn't seen any, this AI can only answer the owner.
      }
    }));
  }

  /** If he's only thinking for himself, what's left has to last until the reset. */
  function when(model: Model): number {
    const failed = failures.get(model)?.until ?? 0;
    if (model.cost === 'none') return failed;
    if (model.cost === 'hidden') return Infinity;
    const known = limits.get(model);
    // Claude only shows its limits with an answer, so he has to use it once to see them.
    if (!known?.length) return model.limits ? Infinity : failed;
    return Math.max(failed, readyAt(known, now(), resetsFor(model).length > 0));
  }

  return {
    check,
    /** The earliest time he can think without the owner asking for something. */
    readyAt: () => Math.min(...models.map(when)),
    limits: () => models.map(model => ({ ai: model.name, limits: limits.get(model) ?? [], resets: resetsFor(model), readyAt: when(model) })),
    /** The next reset to use, and whether it's time to use it. The owner can choose an earlier time than when it expires. */
    nextReset(useBy: (id: string) => string | undefined = () => undefined) {
      for (const model of models) {
        const [reset] = resetsFor(model);
        const by = reset && useBy(reset.id);
        const deadline = Math.min(reset?.expiresAt ?? Infinity, by ? Date.parse(by) : Infinity);
        if (reset) return { ai: model.name, ...reset, due: resetIsDue({ ...reset, expiresAt: deadline }, limits.get(model) ?? [], now()) };
      }
    },
    /** This can't be undone, so only call it if trust allows it. */
    async useReset(id: string, signal: AbortSignal): Promise<string> {
      const model = models.find(model => resetsFor(model).some(reset => reset.id === id));
      if (!model?.useReset) throw new Error("That reset isn't available anymore.");
      const outcome = await model.useReset(id, signal);
      checked = -Infinity;
      failures.delete(model);
      return outcome;
    },
    /** Read checks the answer. If it doesn't work, try the next AI. */
    async ask<T>(prompt: string, forOwner: boolean, signal: AbortSignal, read: (text: string) => T): Promise<{ value: T; provider: string }> {
      const failing = (model: Model) => (failures.get(model)?.until ?? 0) > now();
      const choices = forOwner ? [...models.filter(model => !failing(model)), ...models.filter(failing)] : models.filter(model => when(model) <= now());
      const problems: string[] = [];
      for (const model of choices) {
        signal.throwIfAborted();
        const started = now();
        let answer: Answer | undefined;
        try {
          // If one AI gets stuck, stop it and try the next. Writing a lot of code can take longer, but the owner shouldn't have to wait.
          answer = await model.ask(prompt, AbortSignal.any([signal, AbortSignal.timeout((forOwner ? 3 : 10) * 60_000)]));
          if (answer.limits?.length) save(model, answer.limits);
          const value = read(answer.text);
          failures.delete(model);
          log.add({ kind: 'ai', provider: model.name, ok: true, seconds: Math.round((now() - started) / 1000), input: answer.input, output: answer.output });
          return { value, provider: model.name };
        } catch (error) {
          const problem = (error as Error | undefined)?.name === 'TimeoutError' ? `${model.name} took too long.` : error instanceof Error ? error.message : 'It failed.';
          log.add({ kind: 'ai', provider: model.name, ok: false, seconds: Math.round((now() - started) / 1000), input: answer?.input, output: answer?.output, problem: signal.aborted ? 'Stopped.' : problem });
          signal.throwIfAborted();
          // Wait longer each time it fails: 1 minute, then 2, then 4, up to an hour.
          const count = (failures.get(model)?.count ?? 0) + 1;
          failures.set(model, { count, until: now() + Math.min(2 ** (count - 1), 60) * 60_000 });
          problems.push(problem);
        } finally {
          if (model.limits) checked = -Infinity;
        }
      }
      throw new Error(problems.join(' | ') || "AI can't be used yet.");
    },
  };
}

export type AI = ReturnType<typeof openAI>;
