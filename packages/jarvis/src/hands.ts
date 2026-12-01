import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { digestBehaviorCode, resolveTrust, type TrustGrants } from './trust.ts';

const run = promisify(execFile);

export const capabilities = ['yab.open', 'ardia.open', 'mac.activate', 'mac.notify'] as const;
export type Capability = typeof capabilities[number];

export function readCapability(value: string): Capability {
  const capability = capabilities.find(candidate => candidate === value);
  if (!capability) throw new Error('Unknown capability: ' + value);
  return capability;
}

export function handsDigest() {
  const files = ['cli.ts', 'hands.ts', 'tree.ts', 'tree-chat.ts', 'grow.ts', 'measure.ts', 'measure-runner.mjs', 'time.ts', 'nightly.ts', 'self.ts', 'loop.ts', 'mind.ts', 'providers.ts', 'trust.ts', 'watch.ts'];
  return digestBehaviorCode(Object.fromEntries(files.map(file =>
    [file, readFileSync(join(import.meta.dirname, file), 'utf8')])));
}

interface ActionOptions {
  capability: Capability;
  argument: string;
  grants: TrustGrants;
  digest: string;
  approved: boolean;
  signal: AbortSignal;
}

export function actionCommand(capability: Capability, argument: string): [string, string[]] {
  if (!argument.trim() || argument.length > 1000) throw new Error('Action argument is empty or too long.');
  switch (capability) {
    case 'mac.activate':
      if (!/^[\w-]+(?:\.[\w-]+)+$/.test(argument)) throw new Error('Supply an app bundle identifier.');
      return ['/usr/bin/open', ['-b', argument]];
    case 'mac.notify':
      return ['/usr/bin/osascript', [
        '-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title "Rufus"',
        '-e', 'end run', '--', argument,
      ]];
    case 'yab.open':
    case 'ardia.open': {
      const url = new URL(argument);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Supply an HTTPS URL.');
      return capability === 'yab.open'
        ? ['yab', ['exec', `const tab = open(${JSON.stringify(url.href)}); return tab.snapshot();`]]
        : ['ardia', ['browse', 'tab', 'new', url.href]];
    }
  }
}

export async function performAction(options: ActionOptions, execute = async (
  file: string, args: string[], signal: AbortSignal,
) => {
  await run(file, args, { signal, timeout: 20_000, maxBuffer: 64_000 });
}): Promise<'suggested' | 'awaiting approval' | 'performed'> {
  const { capability, argument, grants, digest, approved, signal } = options;
  const [file, args] = actionCommand(capability, argument);
  const level = resolveTrust(grants, capability, digest);
  if (level === 'suggest') return 'suggested';
  if (level === 'ask' && !approved) return 'awaiting approval';
  signal.throwIfAborted();
  await execute(file, args, signal);
  return 'performed';
}
