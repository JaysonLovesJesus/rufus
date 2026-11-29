/**
 * Real Claude CLI ModelProvider for the Rufus NL-native language (.rf).
 * Reuses Rufus's isolated ClaudeCliProvider (stream-json, warm slots, no session leakage).
 */
import { ClaudeCliProvider } from '../../../src/providers/claude';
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
  /** Optional struct schemas so Claude emits exact JSON fields for struct extractions. */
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

export class ClaudeLangProvider implements ModelProvider {
  private readonly fast: ClaudeCliProvider;
  private readonly standard: ClaudeCliProvider;
  private readonly reasoning: ClaudeCliProvider;
  private readonly verifier: ClaudeCliProvider;
  private readonly structs: Record<string, StructFieldSchema[]>;

  constructor(opts: ClaudeLangProviderOptions = {}) {
    const timeoutMs = opts.timeoutMs ?? 60_000;
    this.fast = new ClaudeCliProvider({ model: opts.fastModel ?? 'haiku', effort: 'low', timeoutMs });
    this.standard = new ClaudeCliProvider({ model: opts.defaultModel ?? 'sonnet', effort: 'low', timeoutMs });
    this.reasoning = new ClaudeCliProvider({ model: opts.reasoningModel ?? 'sonnet', timeoutMs });
    this.verifier = new ClaudeCliProvider({ model: opts.verifyModel ?? 'haiku', effort: 'low', timeoutMs });
    this.structs = opts.structs ?? {};
  }

  private pickProvider(target: string): ClaudeCliProvider {
    if (target === 'fast') return this.fast;
    if (target === 'reasoning') return this.reasoning;
    return this.standard;
  }

  async ask(req: ModelAskRequest): Promise<ModelAskResponse> {
    const cli = this.pickProvider(req.target);
    const typeName = req.expectedType?.replace(/\?$/, '').trim();
    const structFields = typeName ? this.structs[typeName] : undefined;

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

    const res = await cli.completeWithStats({ system, prompt: userLines.join('\n') });
    const raw = res.text.trim();
    const costUsd = res.stats?.costUsd ?? 0;

    if (typeName === 'bool' || typeName === 'boolean') {
      return { output: /^true\b/i.test(raw), costUsd };
    }
    if (structFields && /^null$/i.test(raw)) {
      return { output: null, costUsd };
    }
    return { output: raw, costUsd };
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

    const res = await this.verifier.completeWithStats({ system, prompt });
    const raw = res.text.trim();
    const costUsd = res.stats?.costUsd ?? 0;
    const parsed = parseJsonLoose(raw);
    if (parsed && typeof parsed.passed === 'boolean') {
      return {
        passed: parsed.passed,
        reason: typeof parsed.reason === 'string' ? parsed.reason : undefined,
        costUsd,
      };
    }
    return { passed: /\btrue\b/i.test(raw), reason: raw.slice(0, 140), costUsd };
  }

  async close(): Promise<void> {
    await Promise.all([
      this.fast.close?.(),
      this.standard.close?.(),
      this.reasoning.close?.(),
      this.verifier.close?.(),
    ]);
  }
}
