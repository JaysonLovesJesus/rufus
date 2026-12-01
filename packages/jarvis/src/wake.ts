import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Log } from './log.ts';
import { openStore } from './store.ts';

const run = promisify(execFile);

interface Start {
  /** The version Rufus was last started with. */
  commit?: string;
  /** Saved when someone starts him, then used once when he wakes up. */
  next?: { why?: string; changes: string[]; unsaved: boolean;
    /** Left out if Rufus can't tell. */
    updated?: boolean };
}

const openStart = (directory: string) => openStore<Start>(directory, 'start', () => ({}));

/** Before starting Rufus, save why he's starting and what changed since last time. */
export async function prepareWake(directory: string, code: string, why?: string) {
  const git = async (...args: string[]) => (await run('git', ['-C', code, ...args], { timeout: 10_000 })).stdout.trim();
  const before = openStart(directory).read().commit;
  let commit: string | undefined, changes: string[] = [], unsaved = false;
  try {
    commit = await git('rev-parse', 'HEAD');
    unsaved = !!await git('status', '--porcelain', '--', code);
    if (before && before !== commit) changes = (await git('log', '--reverse', '--format=%s', `${before}..${commit}`)).split('\n').filter(Boolean);
  } catch {
    // This copy isn't in Git, or Git doesn't have the old version anymore.
  }
  openStart(directory).change(start => Object.assign(start, {
    commit: commit ?? before, next: { why: why?.trim() || undefined, changes, unsaved, updated: commit && before ? commit !== before : undefined },
  }));
}

/** Work out why Rufus woke up without using AI. There's no message if he already told the owner he keeps stopping. */
export function wakeUp(directory: string, log: Log, bootedAt: number): { why: string; message?: string } {
  const last = log.recent.at(-1);
  const lastStart = log.recent.filter(event => event.kind === 'started').at(-1);
  const thoughtSince = lastStart && log.recent.some(({ kind }, index) => kind === 'thought' && index > log.recent.indexOf(lastStart));
  let next: Start['next'];
  openStart(directory).change(start => {
    next = start.next;
    delete start.next;
    return next;
  });

  if (next) {
    const { why, changes, unsaved, updated } = next;
    const reason = unsaved || updated ? 'I was updated.' : updated === false ? 'I was restarted. My code is the same.' : 'I was restarted.';
    const list = [...changes, ...(unsaved ? ["Some changes that aren't saved in Git yet"] : [])].map(change => `- ${change}`);
    const text = [reason, ...(why ? [why] : []), ...(list.length ? ['What changed:\n' + list.join('\n')] : [])].join('\n\n');
    return { why: text, message: `I'm back. ${text}`.slice(0, 4000) };
  }
  if (!last) return { why: 'This is my first time waking up.', message: "I'm awake for the first time." };
  const time = new Date(last.at).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  if (Date.parse(last.at) < bootedAt) return { why: 'The Mac restarted.', message: `I'm back. Your Mac restarted. The last thing I saved was on ${time}.` };
  const why = `I stopped unexpectedly after ${time}, and I don't know why yet.`;
  // If he keeps stopping before he can think, tell the owner only once.
  const alreadySaid = lastStart?.kind === 'started' && lastStart.why?.startsWith('I stopped unexpectedly') && !thoughtSince;
  return { why, ...(alreadySaid ? {} : { message: `I'm back. ${why}` }) };
}
