import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';

/** How much of one limit is used, and when it resets. */
export interface Limit {
  name: string;
  /** From 0 to 100. */
  used: number;
  resetsAt: number;
  minutes: number;
  /** Where Rufus started in this window. He spreads out what was left from here. */
  start?: { at: number; used: number };
}

/** A one-time reset for all of ChatGPT's limits. */
export interface Reset {
  id: string;
  expiresAt?: number;
}

export interface Usage {
  limits: Limit[];
  resets?: Reset[];
}

/** Resets that still work, with the one that expires first at the front. */
export const usable = (resets: Reset[], now: number) => resets.filter(({ expiresAt = Infinity }) => expiresAt > now)
  .sort((left, right) => (left.expiresAt ?? Infinity) - (right.expiresAt ?? Infinity));

/**
 * Keep the same starting point until the limit resets. While there's a reset to use, keep moving it.
 * Then, once the resets are gone, he spreads out what's left from there.
 */
export function keepStart(limits: Limit[], before: Limit[], now: number, hasReset = false): Limit[] {
  return limits.map(limit => {
    const old = before.find(({ name }) => name === limit.name);
    const sameWindow = !hasReset && old?.start && Math.abs(old.resetsAt - limit.resetsAt) < limit.minutes * 60_000 / 2 && limit.used >= old.start.used;
    return { ...limit, start: sameWindow ? old.start : { at: now, used: limit.used } };
  });
}

/**
 * Spread what was left evenly until the limit resets. This returns when there's enough to keep going.
 * Anything the owner uses counts too, so Rufus slows down when they use more. He can always answer them.
 * With a reset to use, he only waits if a limit has run out.
 */
export function readyAt(limits: Limit[], now: number, hasReset = false): number {
  return Math.max(0, ...limits.filter(({ resetsAt }) => resetsAt > now).map(({ used, resetsAt, start }) => {
    if (used >= 100) return resetsAt;
    return start && !hasReset ? start.at + (resetsAt - start.at) * (used - start.used) / (100 - start.used) : 0;
  }));
}

/** Leave enough time to try again if the Mac is offline. */
const lastChance = 15 * 60_000;

/**
 * Use a reset when the longest limit has run out. If it would expire before the shortest limit resets, use as much as possible first.
 * Then use it when the shortest limit runs out, or at the last chance. Otherwise, the shortest limit resets soon anyway.
 */
export function resetIsDue({ expiresAt = Infinity }: Reset, limits: Limit[], now: number): boolean {
  const current = limits.filter(({ resetsAt }) => resetsAt > now).sort((left, right) => left.minutes - right.minutes);
  if (!current.some(({ used }) => used > 0)) return false;
  const [shortest] = current;
  return current.at(-1)!.used >= 100 || expiresAt - now <= lastChance || (shortest.used >= 100 && expiresAt <= shortest.resetsAt);
}

/** Ask Codex something about the account. This doesn't use any AI. */
function askCodex<T>(file: string, method: string, params: object | undefined, read: (result: any) => T | undefined, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], signal, timeout: 20_000 });
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n');
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', () => reject(new Error("Codex didn't answer.")));
    let text = '';
    child.stdout.setEncoding('utf8').on('data', chunk => {
      text += chunk;
      const lines = text.split('\n');
      text = lines.pop()!;
      for (const line of lines) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 1) {
          send({ method: 'initialized' });
          send({ id: 2, method, params });
        } else if (message.id === 2) {
          const answer = read(message.result);
          if (answer !== undefined) resolve(answer);
          child.kill();
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'rufus', title: 'Rufus', version: '4' } } });
  });
}

/** Check how much of ChatGPT's limits are used, and which resets are available. */
export function readCodexUsage(file: string, signal: AbortSignal): Promise<Usage> {
  return askCodex(file, 'account/rateLimits/read', undefined, result => {
    const { primary, secondary } = result?.rateLimits ?? {};
    const limits = [primary, secondary].flatMap(limit => [limit?.usedPercent, limit?.resetsAt, limit?.windowDurationMins].every(Number.isFinite)
      ? [{ name: `${Math.round(limit.windowDurationMins / 60)} hours`, used: limit.usedPercent, resetsAt: limit.resetsAt * 1000, minutes: limit.windowDurationMins }] : []);
    const resets: Reset[] = (result?.rateLimitResetCredits?.credits ?? []).flatMap((credit: any) =>
      credit?.status === 'available' && credit.resetType === 'codexRateLimits' && typeof credit.id === 'string'
        ? [{ id: credit.id, ...(Number.isFinite(credit.expiresAt) ? { expiresAt: credit.expiresAt * 1000 } : {}) }] : []);
    return limits.length ? { limits, resets } : undefined;
  }, signal);
}

/** Use one specific reset. Trying the same one again never uses another. This can't be undone, so only call it if trust allows it. */
export function useCodexReset(file: string, id: string, signal: AbortSignal): Promise<string> {
  const hex = createHash('sha256').update(id).digest('hex');
  const idempotencyKey = [hex.slice(0, 8), hex.slice(8, 12), '4' + hex.slice(13, 16), '8' + hex.slice(17, 20), hex.slice(20, 32)].join('-');
  return askCodex(file, 'account/rateLimitResetCredit/consume', { creditId: id, idempotencyKey },
    result => typeof result?.outcome === 'string' ? result.outcome : undefined, signal);
}

/** Read the limits Claude includes with each answer. */
export function readClaudeLimits(info: unknown): Limit[] {
  const windows = (info as { unifiedWindows?: Record<string, { utilization?: unknown; resetsAt?: unknown }> } | null)?.unifiedWindows ?? {};
  return ([['five_hour', 300], ['seven_day', 10_080]] as const).flatMap(([name, minutes]) => {
    const { utilization, resetsAt } = windows[name] ?? {};
    return typeof utilization === 'number' && typeof resetsAt === 'number'
      ? [{ name: `${minutes / 60} hours`, used: utilization * 100, resetsAt: resetsAt * 1000, minutes }] : [];
  });
}
