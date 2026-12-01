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

/** What looking can't do: change files, use the internet, open or control apps, or affect other programs. */
const profile = (scratch: string) => `(version 1)
(allow default)
(deny network*)
(deny file-write*)
(allow file-write* (literal "/dev/null") (literal "/dev/dtracehelper") (literal "/dev/tty") (subpath ${JSON.stringify(scratch)}))
(deny appleevent-send)
(deny lsopen)
(deny mach-lookup)
(deny mach-register)
(deny iokit-open)
(deny ipc-posix-shm-write*)
(deny signal)
(allow signal (target same-sandbox))
${secrets.map(secret => `(deny file-read* (regex #"${secret}"))`).join('\n')}`;

/** Hide anything that still looks like a password, key or login. */
export function hideSecrets(text: string): string {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(-----END [^-]*PRIVATE KEY-----|$)/g, '[hidden]')
    .replace(/\b(sk|pk|rk|whsec)[-_][A-Za-z0-9_-]{16,}|\b(gh[pousr]|github_pat|xox[abprs]|AKIA|AIza|glpat)[-_A-Za-z0-9]{12,}|\beyJ[\w-]{10,}\.[\w-]+\.?[\w-]*|\b\d{6,}:[A-Za-z0-9_-]{30,}/g, '[hidden]')
    .replace(/((?:api[_-]?key|token|secret|password|passwd|authorization)["']?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s"',;]{8,}/gi, '$1[hidden]')
    .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, '$1[hidden]@');
}

const maxOutput = 8000;

async function run(file: string, args: string[], seconds: number, signal: AbortSignal, scratch?: string): Promise<Result> {
  signal.throwIfAborted();
  return new Promise(resolve => {
    const path = `${join(homedir(), '.local', 'bin')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
    // Don't give it Rufus's own environment, because that can have keys in it.
    const child = spawn(file, args, {
      cwd: homedir(), detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { HOME: homedir(), USER: process.env.USER, PATH: path, LANG: 'en_US.UTF-8', ...(scratch ? { TMPDIR: scratch } : {}) },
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

/** Look at anything on the Mac except secrets. It can't change anything or send anything out. */
export const look: Run = async (command, signal) => {
  if (process.platform !== 'darwin') return { ok: false, output: 'Looking around only works on a Mac for now.' };
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'rufus-look-')));
  try {
    return await run('/usr/bin/sandbox-exec', ['-p', profile(scratch), '/bin/zsh', '-fc', command], 30, signal, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
};

/** Do anything the owner could do on this Mac. Only call this after trust allows it. */
export const act: Run = (command, signal) => run('/bin/zsh', ['-fc', command], 300, signal);
