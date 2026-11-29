/**
 * Self-contained Claude CLI ModelProvider for the .rf language runtime.
 * Spawns isolated `claude -p` processes directly (zero dependency on legacy v2 code).
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import type {
  ModelAskRequest,
  ModelAskResponse,
  ModelProvider,
  ModelVerifyRequest,
  ModelVerifyResponse,
  StructFieldSchema,
} from './runtime';

export interface ClaudeLangProviderOptions {
  fastModel?: string;
  defaultModel?: string;
  reasoningModel?: string;
  verifyModel?: string;
  timeoutMs?: number;
  structs?: Record<string, StructFieldSchema[]>;
}

function formatRefs(refs: Record<string, unknown>): string {
  const entries = Object.entries(refs);
  if (!entries.length) return '(none)';
  return entries
    .map(([k, v]) => `- ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    .join('\n');
}

function parseJsonLoose(text: string): Record<string, unknown> | null {
  const trimmed = text.trim().replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?```$/, '').trim();
  try {
    const v = JSON.parse(trimmed);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    const s = trimmed.indexOf('{');
    const e = trimmed.lastIndexOf('}');
    if (s >= 0 && e > s) {
      try {
        const v = JSON.parse(trimmed.slice(s, e + 1));
        return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function runClaudeCli(opts: {
  model: string;
  system: string;
  prompt: string;
  effort?: string;
  timeoutMs: number;
}): Promise<{ text: string; costUsd: number }> {
  const args = [
    ...(opts.effort ? ['--effort', opts.effort] : []),
    '-p',
    '--output-format',
    'json',
    '--strict-mcp-config',
    '--mcp-config',
    '{"mcpServers":{}}',
    '--tools',
    '',
    '--setting-sources',
    '',
    '--safe-mode',
    '--no-session-persistence',
    '--system-prompt',
    opts.system,
    '--model',
    opts.model,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, {
      cwd: os.tmpdir(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let done = false;

    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill('SIGKILL');
      reject(new Error(`claude CLI timed out after ${opts.timeoutMs}ms`));
    }, opts.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const parsed = parseJsonLoose(stdout);
      if (parsed) {
        if (parsed.is_error === true) {
          reject(new Error(`claude CLI error: ${String(parsed.result ?? stderr).slice(0, 300)}`));
          return;
        }
        resolve({
          text: String(parsed.result ?? '').trim(),
          costUsd: typeof parsed.total_cost_usd === 'number' ? parsed.total_cost_usd : 0,
        });
        return;
      }
      if (code !== 0) {
        reject(new Error(`claude CLI exited ${code}: ${(stderr || stdout).trim().slice(0, 300)}`));
        return;
      }
      resolve({ text: stdout.trim(), costUsd: 0 });
    });

    child.stdin.write(opts.prompt);
    child.stdin.end();
  });
}

export class ClaudeLangProvider implements ModelProvider {
  private readonly fastModel: string;
  private readonly defaultModel: string;
  private readonly reasoningModel: string;
  private readonly verifyModel: string;
  private readonly timeoutMs: number;
  private readonly structs: Record<string, StructFieldSchema[]>;

  constructor(opts: ClaudeLangProviderOptions = {}) {
    this.fastModel = opts.fastModel ?? 'haiku';
    this.defaultModel = opts.defaultModel ?? 'sonnet';
    this.reasoningModel = opts.reasoningModel ?? 'sonnet';
    this.verifyModel = opts.verifyModel ?? 'haiku';
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.structs = opts.structs ?? {};
  }

  private pickModel(target: string): { model: string; effort?: string } {
    if (target === 'fast') return { model: this.fastModel, effort: 'low' };
    if (target === 'reasoning') return { model: this.reasoningModel };
    return { model: this.defaultModel, effort: 'low' };
  }

  async ask(req: ModelAskRequest): Promise<ModelAskResponse> {
    const { model, effort } = this.pickModel(req.target);
    const typeName = req.expectedType?.replace(/\?$/, '').trim();
    const structFields = req.structSchema ?? (typeName ? this.structs[typeName] : undefined);

    let system = [
      'You are executing a typed `ask` expression inside the .rf programming language runtime.',
      'Be accurate, concise, and strictly grounded in the provided Grounded Evidence.',
      'Never invent facts not present in the Grounded Evidence.',
    ].join('\n');

    if (structFields && structFields.length > 0) {
      const schemaDesc = structFields
        .map((f) => `"${f.name}": ${f.type}${f.optional ? ' (optional)' : ''}`)
        .join(', ');
      system += `\nReturn ONLY valid JSON matching { ${schemaDesc} }, or the literal word null if the input does not contain the requested data. No prose, no markdown fences.`;
    } else if (typeName === 'bool' || typeName === 'boolean') {
      system += '\nReturn ONLY the single word "true" or "false".';
    } else if (typeName && /^[A-Z]/.test(typeName) && typeName !== 'String') {
      system += `\nExpected output type/spec: ${typeName}. Return ONLY the final value (JSON if a struct, or plain text if a reply spec), with no preamble.`;
    }

    const userLines = [`Task: ${req.prompt}`];
    if (req.refs && Object.keys(req.refs).length > 0) {
      userLines.push('', 'Grounded Evidence (immutable values from code):', formatRefs(req.refs));
    }
    if (req.messages && req.messages.length > 0) {
      userLines.push(
        '',
        'Prior Session History:',
        ...req.messages.map((m) => `[${m.role}]: ${m.content}`),
      );
    }

    const res = await runClaudeCli({
      model,
      effort,
      system,
      prompt: userLines.join('\n'),
      timeoutMs: this.timeoutMs,
    });
    const raw = res.text;

    if (typeName === 'bool' || typeName === 'boolean') {
      return { output: /^true\b/i.test(raw), costUsd: res.costUsd };
    }
    if (structFields && /^null$/i.test(raw)) {
      return { output: null, costUsd: res.costUsd };
    }
    return { output: raw, costUsd: res.costUsd };
  }

  async verify(req: ModelVerifyRequest): Promise<ModelVerifyResponse> {
    const system = [
      'You are the semantic verifier for the .rf programming language.',
      'Check whether the candidate value strictly satisfies the spec meaning given the grounded evidence.',
      'Return ONLY valid JSON: {"passed": true|false, "reason": "short explanation"}',
    ].join('\n');

    const draftStr = typeof req.draft === 'string' ? req.draft : JSON.stringify(req.draft);
    const prompt = [
      `Spec (${req.specName}): ${req.meaning}`,
      `Candidate value: ${draftStr}`,
      req.refs && Object.keys(req.refs).length > 0
        ? `Grounded Evidence:\n${formatRefs(req.refs)}`
        : 'Grounded Evidence: (none)',
    ].join('\n\n');

    const res = await runClaudeCli({
      model: this.verifyModel,
      effort: 'low',
      system,
      prompt,
      timeoutMs: this.timeoutMs,
    });
    const parsed = parseJsonLoose(res.text);
    if (parsed && typeof parsed.passed === 'boolean') {
      return {
        passed: parsed.passed,
        reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
        costUsd: res.costUsd,
      };
    }
    return { passed: /\btrue\b/i.test(res.text), reason: res.text.slice(0, 140), costUsd: res.costUsd };
  }

  async close(): Promise<void> {
    // One-shot processes exit cleanly on completion.
  }
}
