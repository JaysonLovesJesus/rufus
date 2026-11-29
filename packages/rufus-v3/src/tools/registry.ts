export type ToolEffect = 'read' | 'write';

export interface ToolReceipt {
  tool: string;
  effect: ToolEffect;
  ok: boolean;
  summary: string;
  data?: unknown;
  error?: string;
  durationMs: number;
  at: string;
}

export interface ToolContext {
  workspaceDir: string;
  signal?: AbortSignal;
}

export interface V3Tool {
  name: string;
  effect: ToolEffect;
  description: string;
  run(input: unknown, ctx: ToolContext): Promise<ToolReceipt>;
}

export function defineTool(
  name: string,
  effect: ToolEffect,
  description: string,
  run: (input: unknown, ctx: ToolContext) => Promise<Pick<ToolReceipt, 'summary' | 'data'>>,
): V3Tool {
  return {
    name,
    effect,
    description,
    async run(input, ctx) {
      const started = performance.now();
      const at = new Date().toISOString();
      try {
        ctx.signal?.throwIfAborted();
        const result = await run(input, ctx);
        return { ...result, tool: name, effect, ok: true, at, durationMs: performance.now() - started };
      } catch (error) {
        return {
          tool: name, effect, ok: false, summary: name + ' failed',
          error: error instanceof Error ? error.message : String(error),
          at, durationMs: performance.now() - started,
        };
      }
    },
  };
}

export function inputString(input: unknown, key: string, allowEmpty = false): string {
  const value = (input as Record<string, unknown> | null | undefined)?.[key];
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) {
    throw new Error('Expected a string for ' + key);
  }
  return value;
}

export class ToolRegistry {
  private readonly tools = new Map<string, V3Tool>();

  constructor(private readonly timeoutMs = 15_000) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
      throw new Error('Invalid tool timeout');
    }
  }

  register(tool: V3Tool): void {
    if (this.tools.has(tool.name)) throw new Error('Tool already registered: ' + tool.name);
    this.tools.set(tool.name, tool);
  }

  get(name: string): V3Tool | undefined {
    return this.tools.get(name);
  }

  list(): V3Tool[] {
    return [...this.tools.values()];
  }

  async execute(name: string, input: unknown, ctx: ToolContext): Promise<ToolReceipt> {
    const tool = this.get(name);
    const started = performance.now();
    const at = new Date().toISOString();
    const controller = new AbortController();
    const signal = controller.signal;
    const cancel = () => controller.abort(ctx.signal?.reason);
    ctx.signal?.addEventListener('abort', cancel, { once: true });
    if (ctx.signal?.aborted) cancel();
    const timer = setTimeout(() => controller.abort(new Error('Tool timed out')), this.timeoutMs);
    let rejectOnAbort: (() => void) | undefined;
    try {
      if (!tool) throw new Error('Unknown tool: ' + name);
      signal.throwIfAborted();
      const canceled = new Promise<never>((_, reject) => {
        rejectOnAbort = () => reject(signal.reason);
        signal.addEventListener('abort', rejectOnAbort, { once: true });
      });
      const receipt = await Promise.race([
        canceled,
        Promise.resolve().then(() => tool.run(input, { ...ctx, signal })),
      ]);
      return { ...receipt, tool: name, effect: tool.effect, at, durationMs: performance.now() - started };
    } catch (error) {
      return {
        tool: name, effect: tool?.effect ?? 'write', ok: false, summary: name + ' failed',
        error: error instanceof Error ? error.message : String(error),
        at, durationMs: performance.now() - started,
      };
    } finally {
      clearTimeout(timer);
      if (rejectOnAbort) signal.removeEventListener('abort', rejectOnAbort);
      ctx.signal?.removeEventListener('abort', cancel);
    }
  }
}
