import { spawn } from 'node:child_process';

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

/** Keep the same starting point until the limit resets. */
export function keepStart(limits: Limit[], before: Limit[], now: number): Limit[] {
  return limits.map(limit => {
    const old = before.find(({ name }) => name === limit.name);
    const sameWindow = old?.start && Math.abs(old.resetsAt - limit.resetsAt) < limit.minutes * 60_000 / 2 && limit.used >= old.start.used;
    return { ...limit, start: sameWindow ? old.start : { at: now, used: limit.used } };
  });
}

/**
 * Spread what was left evenly until the reset. This returns when there's enough to keep going.
 * Anything the owner uses counts too, so Rufus slows down when they use more. He can always answer them.
 */
export function readyAt(limits: Limit[], now: number): number {
  return Math.max(0, ...limits.filter(({ resetsAt }) => resetsAt > now).map(({ used, resetsAt, start }) => {
    if (used >= 100) return resetsAt;
    return start ? start.at + (resetsAt - start.at) * (used - start.used) / (100 - start.used) : 0;
  }));
}

/** Ask Codex how much of the ChatGPT limit is used. This doesn't use any AI. */
export function readCodexLimits(file: string, signal: AbortSignal): Promise<Limit[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], signal, timeout: 20_000 });
    const send = (message: object) => child.stdin.write(JSON.stringify(message) + '\n');
    child.stdin.on('error', () => {});
    child.on('error', reject);
    child.on('close', () => reject(new Error("Codex didn't share its limits.")));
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
          send({ id: 2, method: 'account/rateLimits/read' });
        } else if (message.id === 2) {
          const { primary, secondary } = message.result?.rateLimits ?? {};
          const limits = [primary, secondary].flatMap(limit => [limit?.usedPercent, limit?.resetsAt, limit?.windowDurationMins].every(Number.isFinite)
            ? [{ name: `${Math.round(limit.windowDurationMins / 60)} hours`, used: limit.usedPercent, resetsAt: limit.resetsAt * 1000, minutes: limit.windowDurationMins }] : []);
          if (limits.length) resolve(limits);
          child.kill();
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'rufus', title: 'Rufus', version: '4' } } });
  });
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
