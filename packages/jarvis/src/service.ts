import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, openSync, closeSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const launchctl = '/bin/launchctl';
const run = promisify(execFile);
const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
const xmlEscape = (value: string) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function service(directory: string) {
  if (process.platform !== 'darwin' || !process.getuid) throw new Error('Login service requires macOS.');
  const path = resolve(directory);
  const hash = createHash('sha256').update(path).digest('hex').slice(0, 12);
  const label = 'com.rufus.v4.' + hash;
  const domain = 'gui/' + process.getuid();
  const agents = join(homedir(), 'Library', 'LaunchAgents');
  const plist = join(agents, label + '.plist');
  return { directory: path, label, domain, agents, plist, id: domain + '/' + label };
}

export async function serviceStatus(directory: string) {
  try {
    const { stdout } = await run(launchctl, ['print', service(directory).id]);
    return /\bstate = running\b/.test(stdout) ? 'running' : 'loaded';
  } catch {
    return 'stopped';
  }
}

export async function startService(directory: string) {
  const job = service(directory);
  if (await serviceStatus(directory) !== 'stopped') throw new Error('Rufus is already loaded.');
  mkdirSync(job.agents, { recursive: true, mode: 0o700 });
  const log = join(job.directory, 'service.log');
  closeSync(openSync(log, 'a', 0o600));
  const runtime = join(job.directory, 'runtime-' + randomUUID());
  cpSync(dirname(cli), runtime, {
    recursive: true,
    filter: path => !path.endsWith('.test.ts'),
  });
  const args = [process.execPath, join(runtime, 'cli.ts'), '--state', job.directory, 'run'].map(value =>
    '<string>' + xmlEscape(value) + '</string>').join('');
  const path = [join(homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${job.label}</string>
<key>ProgramArguments</key><array>${args}</array>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xmlEscape(path)}</string></dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
<key>StandardOutPath</key><string>${xmlEscape(log)}</string>
<key>StandardErrorPath</key><string>${xmlEscape(log)}</string>
</dict></plist>
`;
  writeFileSync(job.plist, plist, { mode: 0o600 });
  rmSync(join(job.directory, 'STOP'), { force: true });
  try {
    await run(launchctl, ['bootstrap', job.domain, job.plist]);
  } catch {
    rmSync(job.plist, { force: true });
    rmSync(runtime, { recursive: true, force: true });
    throw new Error('Could not load Rufus as a macOS login service.');
  }
}

export async function stopService(directory: string) {
  const job = service(directory);
  writeFileSync(join(job.directory, 'STOP'), '', { mode: 0o600 });
  if (await serviceStatus(directory) !== 'stopped') await run(launchctl, ['bootout', job.id]);
  if (existsSync(job.plist)) rmSync(job.plist);
  for (const item of readdirSync(job.directory)) {
    if (/^runtime-[0-9a-f-]{36}$/.test(item)) rmSync(join(job.directory, item), { recursive: true, force: true });
  }
}
