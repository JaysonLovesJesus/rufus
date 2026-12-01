import { spawn } from 'node:child_process';
import { join } from 'node:path';

/** One moment Rufus saved. It doesn't include the owner's messages, location or AI's guesses. */
export interface Seen {
  at: string;
  app: string;
  title: string;
  url?: string;
}

export type RunMeasure = (code: string, seen: Seen[], now: string) => Promise<number | undefined>;

const runner = join(import.meta.dirname, 'measure-runner.mjs');

/**
 * Run AI's measurement code in its own process, without access to files, the internet or other programs.
 * It only gets what Rufus has seen. If it doesn't return a real number, this returns undefined.
 * Older versions of Node can't block the internet, so the code won't run on those.
 */
export const runMeasure: RunMeasure = async (code, seen, now) => {
  if (!process.allowedNodeEnvironmentFlags.has('--allow-net')) return;
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--permission', `--allow-fs-read=${runner}`, '--max-old-space-size=128', runner], {
      env: {}, timeout: 5000, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk;
      if (output.length > 100) child.kill('SIGKILL');
    });
    child.on('error', () => resolve(undefined));
    child.on('close', status => {
      const value = status === 0 && output ? Number(output) : NaN;
      resolve(Number.isFinite(value) ? value : undefined);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ code, seen, now }));
  });
};
