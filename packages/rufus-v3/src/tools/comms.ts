import { defineTool, inputString } from './registry';

export interface CommsOptions {
  telegram?: (message: string, signal?: AbortSignal) => unknown | Promise<unknown>;
  gmail?: {
    search(query: string, signal?: AbortSignal): unknown | Promise<unknown>;
    archive(id: string, signal?: AbortSignal): unknown | Promise<unknown>;
  };
  calendar?: {
    today(signal?: AbortSignal): unknown | Promise<unknown>;
    update(id: string, changes: Record<string, unknown>, signal?: AbortSignal): unknown | Promise<unknown>;
  };
}

async function sendTelegram(message: string, signal?: AbortSignal): Promise<unknown> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) throw new Error('Telegram credentials are unavailable');
  if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) throw new Error('Invalid Telegram bot token format');
  try {
    const response = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: message }),
      signal,
      redirect: 'error',
    });
    if (!response.ok) throw new Error('Telegram request failed');
    const body = await response.json() as { ok?: boolean; result?: { message_id?: number } };
    if (!body.ok) throw new Error('Telegram rejected the message');
    return { messageId: body.result?.message_id };
  } catch {
    signal?.throwIfAborted();
    throw new Error('Telegram send failed');
  }
}

export function createCommsTools(options: CommsOptions) {
  return [
    defineTool('telegram.send', 'write', 'Send a Telegram message', async (input, ctx) => {
      const message = inputString(input, 'message');
      const data = await (options.telegram ?? sendTelegram)(message, ctx.signal);
      return { summary: 'Sent Telegram message', data };
    }),
    defineTool('gmail.search', 'read', 'Search Gmail messages', async (input, ctx) => {
      const query = inputString(input, 'query');
      if (!options.gmail) throw new Error('Gmail adapter is unavailable');
      return { summary: 'Searched Gmail', data: await options.gmail.search(query, ctx.signal) };
    }),
    defineTool('gmail.archive', 'write', 'Archive a Gmail message', async (input, ctx) => {
      const id = inputString(input, 'id');
      if (!options.gmail) throw new Error('Gmail adapter is unavailable');
      return { summary: 'Archived Gmail message', data: await options.gmail.archive(id, ctx.signal) };
    }),
    defineTool('calendar.today', 'read', "Get today's calendar events", async (_input, ctx) => {
      if (!options.calendar) throw new Error('Calendar adapter is unavailable');
      return { summary: "Retrieved today's calendar", data: await options.calendar.today(ctx.signal) };
    }),
    defineTool('calendar.update', 'write', 'Update a calendar event by ID', async (input, ctx) => {
      const id = inputString(input, 'id');
      const changes = (input as { changes?: unknown }).changes;
      if (!changes || typeof changes !== 'object' || Array.isArray(changes) ||
          Object.keys(changes).length === 0) {
        throw new Error('Expected a nonempty calendar changes object');
      }
      if (!options.calendar) throw new Error('Calendar adapter is unavailable');
      return {
        summary: 'Updated calendar event',
        data: await options.calendar.update(id, changes as Record<string, unknown>, ctx.signal),
      };
    }),
  ];
}
