import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Model } from './providers.ts';

/** Run a program in an empty folder. The prompt goes in and the answer comes out. */
async function ask(name: string, file: string, args: string[], prompt: string, env: NodeJS.ProcessEnv, signal: AbortSignal) {
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'rufus-ai-'));
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = execFile(file, args, { cwd: directory, env, signal, maxBuffer: 512_000 }, (error, output, stderr) => {
        if (!error) return resolve(output);
        if (signal.aborted) return reject(signal.reason);
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return reject(new Error(`${name} isn't installed.`));
        // Don't put the AI's error text in the log, because it could include private details.
        reject(new Error(/usage limit|rate.?limit|hit your limit|quota/i.test(stderr + output) ? `${name} is rate limited.` : `${name} failed.`));
      });
      child.stdin?.on('error', () => {});
      child.stdin?.end(prompt);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

const promptFor = (instructions: string, brief: unknown) => {
  if ((brief as { observation?: { screenshot?: unknown } } | null)?.observation?.screenshot) throw new Error("This provider can't see screenshots.");
  return instructions + '\n\nObservation data:\n' + JSON.stringify(brief);
};

/** Use any program that reads a prompt from standard input and prints the JSON answer. */
export function commandModel(instructions: string, file: string): Model {
  return {
    think: async (brief, signal) =>
      readJson(await ask('The AI program', file, [], promptFor(instructions, brief), process.env, signal)),
  };
}

/** Use a Claude subscription. Claude can't use any tools, and doesn't get skills, memory or project instructions. */
export function claudeModel(instructions: string, file = process.env.JARVIS_CLAUDE_BIN ?? 'claude', account = process.env.JARVIS_CLAUDE_DIR): Model {
  return {
    async think(brief, signal) {
      const args = ['-p', '--safe-mode', '--system-prompt', 'Follow the message you are given.', '--tools', '', '--setting-sources', '',
        '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--output-format', 'json', '--model', 'sonnet', '--effort', 'medium'];
      // Leave out API keys, so this always uses the subscription.
      const env = { HOME: homedir(), USER: process.env.USER, PATH: process.env.PATH, ...(account ? { CLAUDE_CONFIG_DIR: account } : {}) };
      const result = JSON.parse(await ask('Claude', file, args, promptFor(instructions, brief), env, signal)) as { is_error?: boolean; result?: unknown };
      if (result.is_error || typeof result.result !== 'string') {
        throw new Error(/limit/i.test(String(result.result)) ? 'Claude is rate limited.' : 'Claude failed.');
      }
      return readJson(result.result);
    },
  };
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    throw new Error('Model did not return valid JSON');
  }
}

/** Use the first provider that works. If one fails, try the others first for 10 minutes. */
export function firstWorking(models: Model[], now: () => number = Date.now): Model {
  const failedAt = new Map<Model, number>();
  return {
    async think(brief, signal) {
      const failed = (model: Model) => now() - (failedAt.get(model) ?? -Infinity) < 10 * 60_000;
      const errors: string[] = [];
      for (const model of [...models.filter(model => !failed(model)), ...models.filter(failed)]) {
        signal.throwIfAborted();
        try {
          const answer = await model.think(brief, signal);
          failedAt.delete(model);
          return answer;
        } catch (error) {
          signal.throwIfAborted();
          failedAt.set(model, now());
          errors.push(error instanceof Error ? error.message : 'A provider failed.');
        }
      }
      throw new Error(errors.join(' | '));
    },
  };
}
