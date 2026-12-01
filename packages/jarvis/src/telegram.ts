import type { Observation } from './observation.ts';

export interface TelegramConfig {
  token: string;
  ownerChatId?: string | number;
  longPollSeconds?: number;
  fetcher?: typeof fetch;
}

/** Persist alongside all results from a poll before using this cursor again. */
export interface TelegramCursor {
  botId: string;
  nextOffset: number;
}

interface TelegramMessageRef {
  updateId: number;
  messageId: number;
  at: string;
}

export type TelegramObservation = Observation & TelegramMessageRef & { backgroundLocation?: true };

export type TelegramOwnerControl = TelegramMessageRef & (
  | { kind: 'correction'; decisionId: string; text: string }
  | { kind: 'approval'; approvalId: string; approved: boolean }
  | { kind: 'status' | 'actions' }
);

export interface TelegramPoll {
  cursor: TelegramCursor | null;
  observations: TelegramObservation[];
  controls: TelegramOwnerControl[];
}

type TelegramMethod = 'getMe' | 'getWebhookInfo' | 'getUpdates' | 'sendMessage';

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function privateSenderId(message: Record<string, unknown>): number | undefined {
  const chat = object(message.chat);
  const sender = object(message.from);
  if (chat?.type === 'private' && positiveInteger(chat.id) &&
      sender?.id === chat.id && sender.is_bot === false && message.sender_chat === undefined) {
    return chat.id;
  }
}

function parseControl(text: string, ref: TelegramMessageRef): TelegramOwnerControl | undefined {
  if (text === '/status') return { ...ref, kind: 'status' };
  if (text === '/actions') return { ...ref, kind: 'actions' };
  const correction = /^\/correct\s+([\w-]+)\s+([\s\S]+)$/.exec(text);
  if (correction?.[2].trim()) {
    return { ...ref, kind: 'correction', decisionId: correction[1], text: correction[2].trim() };
  }
  const approval = /^\/(approve|deny)\s+([\w-]+)$/.exec(text);
  if (approval) {
    return { ...ref, kind: 'approval', approvalId: approval[2], approved: approval[1] === 'approve' };
  }
}

export function createTelegram(config: TelegramConfig) {
  const { token, fetcher = fetch, longPollSeconds = 25 } = config;
  const botId = /^([1-9]\d*):[A-Za-z0-9_-]+$/.exec(token)?.[1];
  if (!botId) throw new Error('Invalid Telegram bot token format');
  const ownerChatId = config.ownerChatId === undefined ? undefined : Number(config.ownerChatId);
  if (ownerChatId !== undefined &&
      (!positiveInteger(ownerChatId) || String(ownerChatId) !== String(config.ownerChatId))) {
    throw new Error('Telegram owner chat ID must be a positive decimal integer');
  }
  if (!Number.isInteger(longPollSeconds) || longPollSeconds < 0 || longPollSeconds > 50) {
    throw new Error('Telegram long polling requires a timeout from 0 to 50 seconds');
  }

  async function call(method: TelegramMethod, body: Record<string, unknown>, signal?: AbortSignal) {
    const timeout = AbortSignal.timeout((method === 'getUpdates' ? Number(body.timeout) + 10 : 15) * 1000);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetcher(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: requestSignal,
      });
    } catch {
      throw new Error(`Telegram ${method} ${requestSignal.aborted ? 'aborted or timed out' : 'request failed'}`);
    }
    let payload: Record<string, unknown> | undefined;
    try {
      payload = object(await response.json());
    } catch {
      // The response may be an HTTP error page.
    }
    if (!response.ok || payload?.ok !== true) {
      const code = positiveInteger(payload?.error_code) ? payload.error_code : response.status;
      throw new Error(`Telegram ${method} failed (code ${code})`);
    }
    return payload.result;
  }

  async function updates(timeout: number, cursor: TelegramCursor | null, signal?: AbortSignal) {
    const result = await call('getUpdates', {
      timeout,
      ...(cursor ? { offset: cursor.nextOffset } : {}),
    }, signal);
    if (!Array.isArray(result)) throw new Error('Telegram getUpdates returned an invalid update list');

    const byId = new Map<number, Record<string, unknown>>();
    for (const value of result) {
      const update = object(value);
      if (!update || !positiveInteger(update.update_id) || update.update_id >= Number.MAX_SAFE_INTEGER) {
        throw new Error('Telegram getUpdates returned an invalid update ID');
      }
      if (!cursor || update.update_id >= cursor.nextOffset) byId.set(update.update_id, update);
    }
    return [...byId.entries()].sort(([left], [right]) => left - right);
  }

  return {
    async probe(signal?: AbortSignal) {
      const me = object(await call('getMe', {}, signal));
      if (!positiveInteger(me?.id) || String(me.id) !== botId || me.is_bot !== true) {
        throw new Error('Telegram getMe returned an unexpected bot identity');
      }
      const webhook = object(await call('getWebhookInfo', {}, signal));
      if (typeof webhook?.url !== 'string') throw new Error('Telegram getWebhookInfo returned an invalid result');
      return { botId, webhookActive: webhook.url !== '' };
    },

    /** Unconfigured bootstrap, yielding only candidate IDs. Choose and configure the owner explicitly. */
    async discoverChatIds(signal?: AbortSignal): Promise<number[]> {
      if (ownerChatId !== undefined) throw new Error('Telegram chat discovery requires an unconfigured owner');
      const ids = new Set<number>();
      for (const [, update] of await updates(0, null, signal)) {
        const message = object(update.message);
        const id = message && privateSenderId(message);
        if (id !== undefined) ids.add(id);
      }
      return [...ids];
    },

    async poll(cursor: TelegramCursor | null | undefined, signal?: AbortSignal): Promise<TelegramPoll> {
      if (ownerChatId === undefined) throw new Error('Telegram polling requires a configured owner chat ID');
      if (cursor != null && (cursor.botId !== botId || !positiveInteger(cursor.nextOffset))) {
        throw new Error('Invalid Telegram cursor for this bot');
      }
      const observations: TelegramObservation[] = [];
      const controls: TelegramOwnerControl[] = [];
      let nextCursor = cursor ?? null;
      for (const [updateId, update] of await updates(longPollSeconds, cursor ?? null, signal)) {
        nextCursor = { botId, nextOffset: updateId + 1 };
        const edited = !update.message && !!update.edited_message;
        const message = object(update.message ?? update.edited_message);
        if (!message || privateSenderId(message) !== ownerChatId) continue;
        const date = edited ? message.edit_date : message.date;
        if (!positiveInteger(message.message_id) || !positiveInteger(date) ||
            date > 8_640_000_000_000) continue;

        const ref = {
          updateId,
          messageId: message.message_id,
          at: new Date(date * 1000).toISOString(),
        };
        const forwarded = message.forward_origin !== undefined || message.forward_date !== undefined
          || message.via_bot !== undefined || message.is_automatic_forward === true;
        const location = object(message.location);
        if (typeof location?.latitude === 'number' && typeof location.longitude === 'number'
          && Math.abs(location.latitude) <= 90 && Math.abs(location.longitude) <= 180) {
          observations.push({ ...ref, app: 'Telegram', title: 'Shared location', location: true, ...(edited ? { backgroundLocation: true as const } : {}), detail:
            `Shared coordinates: ${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}` });
          continue;
        }
        if (edited) continue;
        const body = typeof message.text === 'string' ? message.text : message.caption;
        if (typeof body !== 'string' || !body.trim()) continue;
        const control = typeof message.text === 'string' && !forwarded &&
          !body.includes(token) ? parseControl(body.trim(), ref) : undefined;
        if (control) controls.push(control);
        else observations.push({ ...ref, app: 'Telegram', title: body.split(token).join('[redacted]'), ...(forwarded ? { forwarded: true as const } : {}) });
      }
      return { cursor: nextCursor, observations, controls };
    },

    async sendMessage(text: string, signal?: AbortSignal): Promise<{ messageId: number }> {
      if (ownerChatId === undefined) throw new Error('Telegram sending requires a configured owner chat ID');
      if (!text.trim() || text.length > 4096 || text.includes(token)) {
        throw new Error('Telegram message must contain 1 to 4096 characters and exclude the bot token');
      }
      const message = object(await call('sendMessage', { chat_id: ownerChatId, text }, signal));
      if (!positiveInteger(message?.message_id)) throw new Error('Telegram sendMessage returned an invalid message ID');
      return { messageId: message.message_id };
    },
  };
}
