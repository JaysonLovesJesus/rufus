import type { V3Event } from '../store';
import type { Sense, SensePollContext } from './types';
import { runCommand, toIso, withTimeout, type CommandRunner } from './util';

export interface CalendarEntry {
  id: string;
  title: string;
  /** ISO timestamp */
  start: string;
  end: string;
  calendar?: string;
  location?: string;
  allDay?: boolean;
}

export interface CalendarFetchRequest {
  from: Date;
  to: Date;
  signal: AbortSignal;
}

export type CalendarFetcher = (req: CalendarFetchRequest) => Promise<CalendarEntry[]>;

const TIMEOUT_MS = 15_000;

/**
 * JXA reader. Uses EventKit when this process already has calendar access (expands
 * recurring events); otherwise asks Calendar.app, which only returns a repeating
 * event's original occurrence.
 */
export const CALENDAR_SCRIPT = `
ObjC.import('EventKit');

function run(argv) {
  const from = new Date(Number(argv[0]));
  const to = new Date(Number(argv[1]));
  const out = [];

  if (Number($.EKEventStore.authorizationStatusForEntityType(0)) === 3) {
    const store = $.EKEventStore.alloc.init;
    const nsDate = (d) => $.NSDate.dateWithTimeIntervalSince1970(d.getTime() / 1000);
    const predicate = store.predicateForEventsWithStartDateEndDateCalendars(nsDate(from), nsDate(to), $());
    const found = store.eventsMatchingPredicate(predicate);
    const iso = (d) => new Date(d.timeIntervalSince1970 * 1000).toISOString();
    for (let i = 0; i < Number(found.count); i++) {
      const e = found.objectAtIndex(i);
      out.push({
        id: ObjC.unwrap(e.eventIdentifier),
        title: ObjC.unwrap(e.title),
        start: iso(e.startDate),
        end: iso(e.endDate),
        calendar: ObjC.unwrap(e.calendar.title),
        location: ObjC.unwrap(e.location),
        allDay: Boolean(e.allDay),
      });
    }
    return JSON.stringify(out);
  }

  const app = Application('Calendar');
  for (const calendar of app.calendars()) {
    const found = calendar.events.whose({
      _and: [{ startDate: { _lessThan: to } }, { endDate: { _greaterThan: from } }],
    })();
    for (const e of found) {
      out.push({
        id: e.uid(),
        title: e.summary(),
        start: e.startDate().toISOString(),
        end: e.endDate().toISOString(),
        calendar: calendar.name(),
        location: e.location(),
        allDay: e.alldayEvent(),
      });
    }
  }
  return JSON.stringify(out);
}
`;

export function parseCalendarOutput(raw: string): CalendarEntry[] {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error('Calendar script did not return JSON');
  }
  if (!Array.isArray(data)) throw new Error('Calendar script returned no event list');

  return (data as Array<Partial<Record<keyof CalendarEntry, unknown>>>).map((item) => {
    const start = toIso(item?.start);
    const end = toIso(item?.end);
    if (typeof item?.id !== 'string' || !start || !end) {
      throw new Error('Calendar script returned an event without an id or dates');
    }
    return {
      id: item.id,
      title: typeof item.title === 'string' && item.title ? item.title : '(untitled)',
      start,
      end,
      ...(typeof item.calendar === 'string' && item.calendar ? { calendar: item.calendar } : {}),
      ...(typeof item.location === 'string' && item.location ? { location: item.location } : {}),
      allDay: item.allDay === true,
    };
  });
}

export function createOsascriptCalendarFetcher(run: CommandRunner = runCommand): CalendarFetcher {
  return async ({ from, to, signal }) => {
    const { stdout } = await run(
      'osascript',
      ['-l', 'JavaScript', '-e', CALENDAR_SCRIPT, String(from.getTime()), String(to.getTime())],
      { timeoutMs: TIMEOUT_MS, signal },
    );
    return parseCalendarOutput(stdout);
  };
}

export interface CalendarSenseOptions {
  fetcher?: CalendarFetcher;
  run?: CommandRunner;
  lookaheadMs?: number;
  id?: string;
  intervalMs?: number;
  timeoutMs?: number;
}

export class CalendarSense implements Sense {
  readonly id: string;
  readonly source = 'calendar';
  readonly intervalMs: number;

  private readonly fetcher: CalendarFetcher;
  private readonly lookaheadMs: number;
  private readonly fetchTimeoutMs: number;

  constructor(opts: CalendarSenseOptions = {}) {
    this.id = opts.id ?? 'calendar';
    this.intervalMs = opts.intervalMs ?? 5 * 60_000;
    this.fetcher = opts.fetcher ?? createOsascriptCalendarFetcher(opts.run);
    this.lookaheadMs = opts.lookaheadMs ?? 24 * 60 * 60_000;
    this.fetchTimeoutMs = Math.min(opts.timeoutMs ?? TIMEOUT_MS, TIMEOUT_MS);
  }

  async poll(ctx: SensePollContext): Promise<V3Event[]> {
    const from = ctx.now;
    const to = new Date(from.getTime() + this.lookaheadMs);
    const entries = await withTimeout('Calendar fetch', this.fetchTimeoutMs, ctx.signal, (signal) =>
      this.fetcher({ from, to, signal }),
    );

    return entries
      .filter((e) => Date.parse(e.end) > from.getTime() && Date.parse(e.start) <= to.getTime())
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
      .map((e) => {
        const when = e.allDay
          ? `${new Date(e.start).toLocaleDateString('en-US')} (all day)`
          : new Date(e.start).toLocaleString('en-US');
        return {
          // The start time is part of the id, so a rescheduled event is sensed again.
          id: `cal_${e.id}_${Date.parse(e.start)}`,
          source: this.source,
          subject: e.title,
          body: `Upcoming: ${e.title} — ${when}${e.location ? ` at ${e.location}` : ''}${e.calendar ? ` [${e.calendar}]` : ''}`,
          at: ctx.now.toISOString(),
          meta: {
            calendarEventId: e.id,
            start: e.start,
            end: e.end,
            allDay: e.allDay ?? false,
            ...(e.calendar ? { calendar: e.calendar } : {}),
            ...(e.location ? { location: e.location } : {}),
          },
        };
      });
  }
}
