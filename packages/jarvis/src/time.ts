import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** What's in front on this Mac right now. */
export interface Look {
  app: string;
  site?: string;
  /** The screen is locked or off. */
  away: boolean;
}

/** How long something was in front during one hour. The hour is the ISO time it started. */
export interface TimeUsed {
  hour: string;
  app: string;
  site?: string;
  minutes: number;
}

const maxGap = 30_000;

/** Save how long each app and website is in front. It never saves page titles or full addresses. */
export function openTime(directory: string) {
  const folder = join(directory, 'time');
  const unsaved = new Map<string, TimeUsed>();
  let last: { look: Look; at: number } | undefined;

  function readDay(day: string): TimeUsed[] {
    try {
      return JSON.parse(readFileSync(join(folder, day + '.json'), 'utf8')) as TimeUsed[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return [];
    }
  }

  /** The time since the last look counts for what was in front then. If Rufus or the Mac stopped in between, it doesn't count. */
  function add(look: Look | undefined, at: number) {
    if (last && !last.look.away && at > last.at && at - last.at <= maxGap) {
      const { app, site } = last.look;
      const hour = new Date(Math.floor(last.at / 3_600_000) * 3_600_000).toISOString();
      const key = JSON.stringify([hour, app, site]);
      const used = unsaved.get(key) ?? { hour, app, ...(site ? { site } : {}), minutes: 0 };
      used.minutes += (at - last.at) / 60_000;
      unsaved.set(key, used);
    }
    last = look && { look, at };
  }

  function save() {
    for (const day of new Set([...unsaved.values()].map(({ hour }) => hour.slice(0, 10)))) {
      const times = readDay(day);
      const adding = [...unsaved].filter(([, { hour }]) => hour.startsWith(day));
      for (const [, used] of adding) {
        const same = times.find(({ hour, app, site }) => hour === used.hour && app === used.app && site === used.site);
        if (same) same.minutes += used.minutes;
        else times.push({ ...used });
      }
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const file = join(folder, day + '.json');
      writeFileSync(file + '.tmp', JSON.stringify(times) + '\n', { mode: 0o600, flush: true });
      renameSync(file + '.tmp', file);
      for (const [key] of adding) unsaved.delete(key);
    }
  }

  /** Read the last 90 days that have any time saved. */
  function read(): TimeUsed[] {
    let days: string[];
    try {
      days = readdirSync(folder).filter(name => /^\d{4}-\d\d-\d\d\.json$/.test(name)).sort().slice(-90);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return [];
    }
    return days.flatMap(name => readDay(name.slice(0, 10)));
  }

  return { add, save, read };
}

/** Look every 10 seconds and save once a minute. This runs on its own so waiting for AI doesn't affect the numbers. */
export function trackTime(options: {
  directory: string; look: (signal: AbortSignal) => Promise<Look>; signal: AbortSignal; onError: (message: string) => void;
}) {
  const time = openTime(options.directory);
  let looking = false, failing = false, saved = Date.now();
  const failed = () => {
    if (!failing && !options.signal.aborted) options.onError("Can't save how long things are used right now.");
    failing = true;
  };
  const timer = setInterval(async () => {
    if (looking || options.signal.aborted) return;
    looking = true;
    try {
      time.add(await options.look(options.signal), Date.now());
      if (Date.now() - saved >= 60_000) {
        saved = Date.now();
        time.save();
      }
      failing = false;
    } catch {
      time.add(undefined, Date.now()); // don't guess what happened during a failed look
      failed();
    } finally {
      looking = false;
    }
  }, 10_000);
  return () => {
    clearInterval(timer);
    try {
      time.save();
    } catch {
      failed();
    }
  };
}
