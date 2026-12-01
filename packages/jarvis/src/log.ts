import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Everything that happens comes in here, including what Rufus thinks and does. */
export type Happening =
  | { kind: 'started'; why?: string }
  /** What was in front on the screen, and for how long. */
  | { kind: 'screen'; app: string; title: string; url?: string; from: string; seconds: number }
  | { kind: 'seen'; source: string; app: string; title: string; url?: string; detail?: string; location?: true }
  | { kind: 'said'; by: 'owner' | 'rufus'; text: string; forwarded?: true; answers?: string[]; branch?: string;
    /** This is an update, not a question. It lists the events it's about. */
    about?: string[] }
  | { kind: 'thought'; branch?: string; why: string; move: string; provider: string }
  /** The result of a command. It shows what happened, not whether it helped. */
  | { kind: 'ran'; how: 'look' | 'learn' | 'check' | 'do'; branch?: string; command: string; ok: boolean; output: string }
  /** He changed his own code, its tests passed and it was saved. */
  | { kind: 'learned'; branch?: string; what: string; commit: string }
  | { kind: 'tree'; branch?: string; change: string }
  | { kind: 'asked'; ask: string; branch?: string; command: string; why: string }
  | { kind: 'answered'; ask: string; branch?: string; approved: boolean; useBy?: string }
  | { kind: 'ai'; provider: string; ok: boolean; seconds: number; input?: number; output?: number; problem?: string }
  | { kind: 'problem'; what: string; branch?: string };

export type Event = Happening & { id: string; at: string };

/** Save everything that happens in one file per day. Rufus can look through all of it. */
export function openLog(directory: string, now: () => number = Date.now) {
  const folder = join(directory, 'log');
  const recent: Event[] = [];

  function readDay(name: string): Event[] {
    return readFileSync(join(folder, name), 'utf8').split('\n').filter(Boolean).flatMap(line => {
      try {
        return [JSON.parse(line) as Event];
      } catch {
        return []; // the Mac turned off while this was being saved
      }
    });
  }

  let days: string[] = [];
  try {
    days = readdirSync(folder).filter(name => /^\d{4}-\d\d-\d\d\.jsonl$/.test(name)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  // Keep the last two days handy. The rest is in the files.
  for (const day of days.slice(-2)) recent.push(...readDay(day));

  function add(happening: Happening): Event {
    const event = { id: randomUUID().slice(0, 8), at: new Date(now()).toISOString(), ...happening } as Event;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    appendFileSync(join(folder, event.at.slice(0, 10) + '.jsonl'), '\n' + JSON.stringify(event), { mode: 0o600 });
    recent.push(event);
    const old = new Date(now() - 2 * 24 * 3_600_000).toISOString();
    if (recent[0].at < old) recent.splice(0, recent.findIndex(({ at }) => at >= old));
    return event;
  }

  return { folder, add, recent: recent as readonly Event[] };
}

export type Log = ReturnType<typeof openLog>;
