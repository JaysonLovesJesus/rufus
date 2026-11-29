import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { defineTool, inputString, type ToolContext } from './registry';

const TIMEOUT_MS = 5_000;
const OUTPUT_BYTES = 32 * 1024;

const readArguments: Readonly<Record<string, RegExp>> = Object.freeze({
  ls: /^(?: -[alhA1]+)*$/,
  git: /^ (?:status(?: --short| --porcelain)?|log(?: --oneline| -[1-9][0-9]?)*)$/,
  ps: /^(?: -[aexuf]+)*$/,
  df: /^(?: -[hkl]+)*$/,
  uname: /^(?: -[asmrvnp]+)*$/,
});

function readCommand(command: string): [string, string[]] {
  const [name, ...args] = command.trim().split(/[ \t]+/);
  if (!Object.hasOwn(readArguments, name) ||
      !readArguments[name].test(args.length ? ' ' + args.join(' ') : '')) {
    throw new Error('Command or arguments are outside the shell.read allowlist');
  }
  const executable = ['/usr/bin/', '/bin/'].map((dir) => dir + name).find(existsSync);
  if (!executable) throw new Error('Command unavailable: ' + name);
  if (name === 'git') {
    args.unshift('--no-pager', '-c', 'core.fsmonitor=false');
    if (args.includes('status')) args.push('--ignore-submodules=all', '--no-renames');
    if (args.includes('log')) args.push('--max-count=100', '--no-notes', '--no-show-signature');
  }
  return [executable, args];
}

function runCommand(executable: string, args: string[], ctx: ToolContext, readonly: boolean) {
  ctx.signal?.throwIfAborted();
  return new Promise<{ stdout: string; stderr: string; truncated: boolean }>((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(executable, args, {
      cwd: ctx.workspaceDir,
      env: readonly ? { PATH: '/usr/bin:/bin', LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } : process.env,
      detached: grouped,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let remaining = OUTPUT_BYTES;
    let truncated = false;
    function collect(chunks: Buffer[], chunk: Buffer) {
      const length = Math.min(remaining, chunk.length);
      if (length) chunks.push(Buffer.from(chunk.subarray(0, length)));
      remaining -= length;
      truncated ||= length < chunk.length;
    }
    function stop(error: unknown) {
      try {
        if (grouped && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // The process group may have already exited.
      }
      child.stdout.destroy();
      child.stderr.destroy();
      finish();
      reject(error);
    }
    const abort = () => stop(ctx.signal?.reason);
    const timer = setTimeout(() => stop(new Error('Shell command timed out')), TIMEOUT_MS);
    function finish() {
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', abort);
    }
    ctx.signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => collect(stdout, chunk));
    child.stderr.on('data', (chunk: Buffer) => collect(stderr, chunk));
    child.once('error', (error) => {
      finish();
      reject(error);
    });
    child.once('close', (code, signal) => {
      finish();
      const data = {
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        truncated,
      };
      if (code === 0) resolve(data);
      else reject(new Error('Command exited with ' + (code ?? signal) + (data.stderr ? '\n' + data.stderr : '')));
    });
  });
}

export const shellTools = [
  defineTool('shell.read', 'read', 'Run an allowlisted system inspection command', async (input, ctx) => {
    const [executable, args] = readCommand(inputString(input, 'command'));
    if (args.includes('status')) {
      const config = await runCommand(executable, ['config', '--includes', '--name-only', '--list'], ctx, true);
      // Git status can run clean filters while inspecting modified worktree files.
      if (config.truncated || /^filter\./im.test(config.stdout)) {
        throw new Error('Git status is unavailable when repository filters are configured');
      }
    }
    return { summary: 'Shell inspection completed', data: await runCommand(executable, args, ctx, true) };
  }),
  defineTool('shell.run', 'write', 'Run a bounded shell command in the workspace', async (input, ctx) => {
    const command = inputString(input, 'command');
    return { summary: 'Shell command completed', data: await runCommand('/bin/sh', ['-c', command], ctx, false) };
  }),
];
