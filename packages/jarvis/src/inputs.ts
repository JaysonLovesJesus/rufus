import type { Log } from './log.ts';
import type { Screen } from './macos.ts';
import type { PollingSource } from './sources.ts';
import { openStore } from './store.ts';
import type { createTelegram, TelegramCursor } from './telegram.ts';

const maxGap = 30_000;

/** Save what's in front and for how long. It doesn't count when the screen is locked or off. */
export function watchScreen(log: Log) {
  let last: { screen: Screen; from: number; to: number } | undefined;
  function save() {
    if (last && !last.screen.away && last.to > last.from) {
      const { app, title, url } = last.screen;
      log.add({ kind: 'screen', app, title, ...(url ? { url } : {}), from: new Date(last.from).toISOString(), seconds: Math.round((last.to - last.from) / 1000) });
    }
    if (last) last.from = last.to;
  }
  return {
    now: () => last?.screen,
    save,
    /** If Rufus or the Mac stopped between looks, that time doesn't count. */
    add(screen: Screen | undefined, at: number) {
      if (last && at > last.to && at - last.to <= maxGap) last.to = at;
      const same = last && screen && at - last.to <= maxGap && JSON.stringify(last.screen) === JSON.stringify(screen);
      // Save long stretches every minute so they aren't lost if the Mac turns off.
      if (!same || at - last!.from >= 60_000) save();
      if (!same) last = screen && { screen, from: at, to: at };
    },
  };
}

/** Put everything from the outside into the log. This keeps running while Rufus is thinking. */
export function openInputs(options: {
  directory: string; log: Log; signal: AbortSignal;
  look?: (signal: AbortSignal) => Promise<Screen>;
  sources: PollingSource[];
  telegram?: ReturnType<typeof createTelegram>;
  /** Handle /approve and /deny. Returns false if there's nothing to answer. */
  answer: (id: string, approved: boolean) => boolean;
  status: () => string;
  now?: () => number;
}) {
  const { log, signal, telegram } = options;
  const now = options.now ?? Date.now;
  const started = now();
  const cursors = openStore<Record<string, unknown>>(options.directory, 'inputs', () => ({}));
  const screen = watchScreen(log);
  const failing = new Set<string>();

  /** Run one check at a time and log a problem once until it works again. */
  function repeat(name: string, every: number, check: () => Promise<void>) {
    let busy = false;
    const run = async () => {
      if (busy || signal.aborted) return;
      busy = true;
      try {
        await check();
        failing.delete(name);
      } catch {
        if (!signal.aborted && !failing.has(name)) log.add({ kind: 'problem', what: `Can't check ${name} right now.` });
        failing.add(name);
      } finally {
        busy = false;
      }
    };
    void run();
    return setInterval(run, every);
  }

  async function checkTelegram() {
    const cursor = cursors.read().telegram as TelegramCursor | undefined;
    const result = await telegram!.poll(cursor, signal);
    signal.throwIfAborted();
    if (JSON.stringify(result.cursor) === JSON.stringify(cursor ?? null)) return;
    // The first time, skip messages from before Rufus started because he may have answered them already.
    const isNew = ({ at }: { at: string }) => cursor || Date.parse(at) >= started - 60_000;
    for (const { title, location, detail, forwarded } of result.observations.filter(isNew)) {
      if (location) log.add({ kind: 'seen', source: 'phone', app: 'Telegram', title: 'Shared location', detail, location });
      else log.add({ kind: 'said', by: 'owner', text: title, ...(forwarded ? { forwarded } : {}) });
    }
    cursors.change(saved => Object.assign(saved, { telegram: result.cursor }));
    for (const control of result.controls.filter(isNew)) {
      if (control.kind === 'approval') {
        const answered = options.answer(control.approvalId, control.approved);
        await telegram!.sendMessage(!answered ? "There's nothing waiting with that ID." : control.approved ? "On it." : "Okay, I won't.", signal);
      } else if (control.kind === 'correction') log.add({ kind: 'said', by: 'owner', text: control.text });
      else await telegram!.sendMessage(options.status(), signal);
    }
  }

  const timers = [
    ...(options.look ? [repeat('the screen', 10_000, async () => {
      try {
        screen.add(await options.look!(signal), now());
      } catch (error) {
        screen.add(undefined, now()); // don't guess what happened during a failed look
        throw error;
      }
    })] : []),
    ...options.sources.map(source => repeat(source.id.split(':')[0], 15_000, async () => {
      const result = await source.poll(cursors.read()[source.id], signal);
      signal.throwIfAborted();
      for (const { app, title, url, detail, location } of result.observations) {
        log.add({ kind: 'seen', source: source.id.split(':')[0], app, title, ...(url ? { url } : {}), ...(detail ? { detail } : {}), ...(location ? { location } : {}) });
      }
      if (JSON.stringify(result.cursor) !== JSON.stringify(cursors.read()[source.id])) {
        cursors.change(saved => Object.assign(saved, { [source.id]: result.cursor }));
      }
    })),
    ...(telegram ? [repeat('Telegram', 2000, checkTelegram)] : []),
  ];
  return {
    screen: screen.now,
    close: () => {
      for (const timer of timers) clearInterval(timer);
      screen.save();
    },
  };
}
