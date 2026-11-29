import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

export interface CommandResult {
  stdout: string;
  stderr: string;
}

export interface CommandOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
  maxBytes?: number;
}

/** Injectable process runner, so every CLI-backed sense can be tested offline. */
export type CommandRunner = (
  command: string,
  args: string[],
  opts: CommandOptions,
) => Promise<CommandResult>;

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Runs a command with a hard deadline. The child gets its own process group, which is
 * SIGKILLed on timeout, abort or runaway output, and the promise rejects immediately.
 */
export const runCommand: CommandRunner = (command, args, opts) =>
  new Promise<CommandResult>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(opts.signal.reason);
      return;
    }

    const child = spawn(command, args, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...opts.env },
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
    let bytes = 0;
    let settled = false;

    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (error) {
        reject(error);
        return;
      }
      resolve({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    };

    const kill = (error: unknown) => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone
      }
      child.stdout.destroy();
      child.stderr.destroy();
      finish(error);
    };

    const collect = (into: Buffer[]) => (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        kill(new Error(`${command} produced more than ${maxBytes} bytes of output`));
        return;
      }
      into.push(chunk);
    };

    const onAbort = () => kill(opts.signal?.reason);
    const timer = setTimeout(
      () => kill(new Error(`${command} timed out after ${opts.timeoutMs}ms`)),
      opts.timeoutMs,
    );
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
    child.on('error', (err) => finish(err)); // keeps err.code (e.g. ENOENT)
    child.on('close', (code, signal) => {
      if (code === 0) {
        finish();
        return;
      }
      const detail = Buffer.concat(stderr).toString('utf8').trim().slice(0, 500);
      finish(new Error(`${command} exited with ${code ?? signal}${detail ? `: ${detail}` : ''}`));
    });
  });

/** Rejects after `ms` (or when `parent` aborts) even if `fn` ignores its signal. */
export async function withTimeout<T>(
  label: string,
  ms: number,
  parent: AbortSignal | undefined,
  fn: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(parent?.reason);
  parent?.addEventListener('abort', onAbort, { once: true });
  if (parent?.aborted) onAbort();
  const timer = setTimeout(
    () => controller.abort(new Error(`${label} timed out after ${ms}ms`)),
    ms,
  );

  try {
    return await new Promise<T>((resolve, reject) => {
      if (controller.signal.aborted) {
        reject(controller.signal.reason);
        return;
      }
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), {
        once: true,
      });
      fn(controller.signal).then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', onAbort);
  }
}

export function readJsonFile<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isMissingCommand(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'ENOENT';
}

export function shortHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/** ISO timestamp from an ISO/RFC date string or epoch milliseconds, if parseable. */
export function toIso(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const numeric = typeof value === 'number' ? value : /^\d{12,}$/.test(value) ? Number(value) : null;
  const date = new Date(numeric ?? value);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}
