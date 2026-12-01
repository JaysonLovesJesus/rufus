import { spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Result {
  ok: boolean;
  output: string;
}

export type Run = (command: string, signal: AbortSignal) => Promise<Result>;

/** Files that usually hold passwords, keys or logins. */
const secrets = [
  '/\\.(ssh|gnupg|aws|azure|kube|docker|netrc|npmrc|pypirc|git-credentials)(/|$)', '/\\.env[^/]*$', '/\\.config/(gh|gcloud|op)(/|$)',
  '/Library/(Keychains|Cookies|Passwords)(/|$)', '/(Cookies|Login Data|Web Data|Local Storage|Session Storage|IndexedDB)[^/]*(/|$)',
  '/[^/]*([Ss]ecret|SECRET|[Cc]redential|CREDENTIAL|[Pp]assword|PASSWORD)[^/]*(/|$)',
  '/([^/]*[-_.])?([Tt]okens?|TOKENS?|[Kk]eys?|KEYS?)(\\.(txt|json|ya?ml))?$', '/auth\\.json$', '\\.(pem|key|p8|p12|pfx|keychain|keychain-db|kdbx)$',
];

/**
 * What the lockdown stops: changing files outside the folders listed, using the internet, opening or controlling apps,
 * and affecting other programs. It also hides his old notes, because his code is his memory now.
 */
export const profile = (canChange: string[], except: string[] = []) => `(version 1)
(allow default)
(deny network*)
(deny file-write*)
(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper") (literal "/dev/tty")${canChange.map(path => ` (subpath ${JSON.stringify(path)})`).join('')})
${except.map(path => `(deny file-write* (subpath ${JSON.stringify(path)}))\n`).join('')}(deny appleevent-send)
(deny lsopen)
(deny mach-lookup)
(deny mach-register)
(deny iokit-open)
(deny ipc-posix-shm-write*)
(deny signal)
(allow signal (target same-sandbox))
${[...secrets, '/old-notes\\.jsonl$'].map(secret => `(deny file-read* (regex #"${secret}"))`).join('\n')}`;

/** Hide anything that still looks like a password, key or login. */
export function hideSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(-----END [^-]*PRIVATE KEY-----|$)/g, '[hidden]')
    .replace(/\b(sk|pk|rk|whsec)[-_][A-Za-z0-9_-]{16,}|\b(gh[pousr]|github_pat|xox[abprs]|AKIA|AIza|glpat)[-_A-Za-z0-9]{12,}|\beyJ[\w-]{10,}\.[\w-]+\.?[\w-]*|\b\d{6,}:[A-Za-z0-9_-]{30,}/g, '[hidden]')
    .replace(/((?:api[_-]?key|token|secret|password|passwd|authorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s"',;]{8,}/gi, '$1[hidden]')
    .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, '$1[hidden]@');
}

const maxOutput = 8000;

async function run(file: string, args: string[], seconds: number, signal: AbortSignal, env: NodeJS.ProcessEnv = {}, cwd = homedir()): Promise<Result> {
  signal.throwIfAborted();
  return new Promise(resolve => {
    const path = `${join(homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
    // Don't give it Rufus's own environment, because that can have keys in it.
    const child = spawn(file, args, {
      cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { HOME: homedir(), USER: process.env.USER, PATH: path, LANG: 'en_US.UTF-8', ...env },
    });
    let output = '', stopped = '';
    const save = (chunk: string) => { if (output.length < maxOutput * 4) output += chunk; };
    child.stdout.setEncoding('utf8').on('data', save);
    child.stderr.setEncoding('utf8').on('data', save);
    const stop = (why: string) => {
      stopped ||= why;
      try {
        process.kill(-child.pid!, 'SIGKILL'); // stop everything it started, too
      } catch {
        // It already finished.
      }
    };
    const timer = setTimeout(() => stop(`Stopped after ${seconds} seconds.`), seconds * 1000);
    const abort = () => stop('Stopped.');
    signal.addEventListener('abort', abort, { once: true });
    const finish = (ok: boolean, problem = '') => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      const text = hideSecrets([output.trim(), stopped, problem].filter(Boolean).join('\n'));
      const short = text.length > maxOutput ? text.slice(0, maxOutput) + '\n[The rest was left out. Look at a smaller part.]' : text;
      resolve({ ok: ok && !stopped, output: short || '(nothing)' });
    };
    child.on('error', error => finish(false, error.message));
    child.on('close', code => finish(code === 0, code ? `Exit code ${code}` : ''));
  });
}

export interface Lockdown {
  /** The folder to run in. */
  folder?: string;
  /** Let the command change that folder, but never its Git history. */
  canChange?: boolean;
  seconds?: number;
  env?: NodeJS.ProcessEnv;
}

/** Look at anything on the Mac except secrets. It can't send anything out, and it can't change anything outside the folder it's given. */
export async function look(command: string, signal: AbortSignal, { folder, canChange, seconds = 30, env }: Lockdown = {}): Promise<Result> {
  if (process.platform !== 'darwin') return { ok: false, output: 'Looking around only works on a Mac for now.' };
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'rufus-look-')));
  try {
    const rules = profile([scratch, ...(folder && canChange ? [folder] : [])], folder && canChange ? [join(folder, '.git')] : []);
    // zsh keeps temporary files somewhere else unless it's told not to.
    return await run('/usr/bin/sandbox-exec', ['-p', rules, '/bin/zsh', '-fc', command], seconds, signal, { ...env, TMPDIR: scratch, TMPPREFIX: join(scratch, 'zsh') }, folder);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** Do anything the owner could do on this Mac. Only call this after trust allows it. */
export const act: Run = (command, signal) => run('/bin/zsh', ['-fc', command], 300, signal);
