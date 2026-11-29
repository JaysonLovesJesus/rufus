import * as path from 'node:path';
import type { PendingHuman, V3Event } from '../store';
import { SenseError, type Sense, type SensePollContext } from './types';
import { errorMessage, readJsonFile, writeJsonAtomic } from './util';

export type TelegramFetch = (
  url: string,
  init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface TelegramMessage {
  message_id: number;
  date: number;
  text?: string;
  caption?: string;
  chat: { id: number | string };
  from?: { id: number | string; is_bot?: boolean; username?: string };
  reply_to_message?: { message_id: number; text?: string; caption?: string };
  forward_origin?: unknown;
  forward_date?: number;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export interface ApprovalReply {
  runId: string;
  stepId: string;
  question: string;
  /**
   * true / false only for an unambiguous yes / no. null means the owner replied about
   * this approval but did not clearly decide: never treat that as approval.
   */
  answer: boolean | null;
  matchedBy: 'run-id' | 'reply' | 'bare';
}

interface TelegramAuth {
  token: string;
  fetcher?: TelegramFetch;
  apiBase?: string;
}

const defaultFetch: TelegramFetch = (url, init) => fetch(url, init);
const MAX_MESSAGE_CHARS = 4096;

async function callTelegram<T>(
  auth: TelegramAuth,
  method: string,
  params: Record<string, unknown>,
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<T> {
  // The token is part of the URL, so it must never reach an error message or senses.json.
  const redact = (text: string) => text.split(auth.token).join('<token>');
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  let status: number;
  let payload: {
    ok?: boolean;
    result?: T;
    description?: string;
    error_code?: number;
    parameters?: { retry_after?: number };
  };

  try {
    const res = await (auth.fetcher ?? defaultFetch)(
      `${auth.apiBase ?? 'https://api.telegram.org'}/bot${auth.token}/${method}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(params),
        signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
      },
    );
    status = res.status;
    payload = (await res.json()) as typeof payload;
  } catch (err) {
    const cause = err instanceof Error && err.cause ? ` (${errorMessage(err.cause)})` : '';
    throw new SenseError(redact(`Telegram ${method} failed: ${errorMessage(err)}${cause}`));
  }

  if (!payload?.ok) {
    const retryAfter = payload?.parameters?.retry_after;
    throw new SenseError(
      redact(
        `Telegram ${method} failed (${payload?.error_code ?? status}): ${payload?.description ?? 'unknown error'}`,
      ),
      retryAfter ? retryAfter * 1000 : undefined,
    );
  }
  return payload.result as T;
}

function splitMessage(text: string): string[] {
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > MAX_MESSAGE_CHARS) {
    const newline = rest.lastIndexOf('\n', MAX_MESSAGE_CHARS);
    const cut = newline > 0 ? newline : MAX_MESSAGE_CHARS;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(newline > 0 ? cut + 1 : cut);
  }
  chunks.push(rest);
  return chunks;
}

export interface SendTelegramOptions extends TelegramAuth {
  chatId: number | string;
  text: string;
  replyToMessageId?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Sends plain text, split to Telegram's size limit. */
export async function sendTelegramMessage(
  opts: SendTelegramOptions,
): Promise<{ messageIds: number[] }> {
  const messageIds: number[] = [];
  for (const [index, chunk] of splitMessage(opts.text).entries()) {
    const result = await callTelegram<{ message_id: number }>(
      opts,
      'sendMessage',
      {
        chat_id: opts.chatId,
        text: chunk,
        ...(index === 0 && opts.replyToMessageId
          ? { reply_parameters: { message_id: opts.replyToMessageId } }
          : {}),
      },
      { timeoutMs: opts.timeoutMs ?? 15_000, signal: opts.signal },
    );
    messageIds.push(result.message_id);
  }
  return { messageIds };
}

const YES = new Set(['yes', 'y', 'approve', 'approved']);
const NO = new Set(['no', 'n', 'deny', 'denied', 'reject']);

function parseYesNo(text: string): boolean | null {
  const word = text
    .trim()
    .toLowerCase()
    .replace(/^\/([a-z]+)(@\w+)?/, '$1')
    .replace(/^[\s:,-]+|[\s:,.!-]+$/g, '');
  if (YES.has(word)) return true;
  if (NO.has(word)) return false;
  return null;
}

function runIdPattern(runId: string): RegExp {
  const escaped = runId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`);
}

/**
 * Matches an owner message to a pending approval: by run id in the text, by replying to a
 * message that quotes the run id or question, or by a bare yes/no when exactly one
 * approval is pending and it existed when the message was sent.
 */
export function detectApprovalReply(
  message: { text: string; replyToText?: string; sentAtMs: number },
  pending: PendingHuman[],
): ApprovalReply | undefined {
  const found = (
    p: PendingHuman,
    answer: boolean | null,
    matchedBy: ApprovalReply['matchedBy'],
  ): ApprovalReply => ({
    runId: p.runId,
    stepId: p.stepId,
    question: p.question,
    answer,
    matchedBy,
  });

  const byId = pending.filter((p) => runIdPattern(p.runId).test(message.text));
  if (byId.length === 1) {
    const rest = message.text.replace(runIdPattern(byId[0].runId), '');
    return found(byId[0], parseYesNo(rest), 'run-id');
  }
  if (byId.length > 1) return undefined;

  const { replyToText } = message;
  if (replyToText !== undefined) {
    const quoted = pending.filter(
      (p) =>
        runIdPattern(p.runId).test(replyToText) ||
        (p.question !== '' && replyToText.includes(p.question)),
    );
    // A reply to anything else is about something else, even if it says "yes".
    return quoted.length === 1 ? found(quoted[0], parseYesNo(message.text), 'reply') : undefined;
  }

  const answer = parseYesNo(message.text);
  if (answer === null || pending.length !== 1) return undefined;
  // Telegram dates are whole seconds, hence the 1s tolerance.
  if (message.sentAtMs + 1000 <= Date.parse(pending[0].createdAt)) return undefined;
  return found(pending[0], answer, 'bare');
}

export interface ParseTelegramOptions {
  ownerChatId: number | string;
  /** Defaults to ownerChatId, which is correct for a private chat with the bot. */
  ownerUserId?: number | string;
  pending?: PendingHuman[];
}

/**
 * Maps updates to events. Only text (or captions) written by the owner in the owner chat
 * become events; `nextOffset` still covers everything that was ignored.
 */
export function parseTelegramUpdates(
  updates: TelegramUpdate[],
  opts: ParseTelegramOptions,
): { events: V3Event[]; nextOffset?: number } {
  const chatId = String(opts.ownerChatId);
  const userId = String(opts.ownerUserId ?? opts.ownerChatId);
  const events: V3Event[] = [];
  let nextOffset: number | undefined;

  for (const update of updates) {
    if (typeof update?.update_id !== 'number') continue;
    nextOffset = Math.max(nextOffset ?? 0, update.update_id + 1);

    const message = update.message;
    if (!message?.from || message.from.is_bot) continue;
    if (String(message.from.id) !== userId || String(message.chat?.id) !== chatId) continue;
    const text = message.text ?? message.caption;
    if (!text) continue;

    const replyTo = message.reply_to_message;
    const forwarded = message.forward_origin !== undefined || message.forward_date !== undefined;
    // Forwarded text was written by someone else, so it can never decide an approval.
    const approval = forwarded
      ? undefined
      : detectApprovalReply(
          {
            text,
            replyToText: replyTo ? (replyTo.text ?? replyTo.caption ?? '') : undefined,
            sentAtMs: message.date * 1000,
          },
          opts.pending ?? [],
        );

    events.push({
      id: `tg_${message.chat.id}_${message.message_id}`,
      source: 'telegram',
      actor: 'owner',
      from: 'owner',
      body: text,
      at: new Date(message.date * 1000).toISOString(),
      meta: {
        updateId: update.update_id,
        chatId: message.chat.id,
        messageId: message.message_id,
        ...(replyTo ? { replyToMessageId: replyTo.message_id } : {}),
        ...(forwarded ? { forwarded: true } : {}),
        ...(approval ? { approval } : {}),
      },
    });
  }
  return { events, nextOffset };
}

export interface TelegramSenseOptions extends TelegramAuth, Omit<ParseTelegramOptions, 'pending'> {
  /** Typically `() => store.listPending()`. */
  pendingApprovals?: () => PendingHuman[] | Promise<PendingHuman[]>;
  /** Where the update offset is persisted (telegram-offset.json). */
  stateDir?: string;
  id?: string;
  intervalMs?: number;
  /** Seconds Telegram holds getUpdates open; 0 for short polling. */
  longPollSeconds?: number;
}

export class TelegramSense implements Sense {
  readonly id: string;
  readonly source = 'telegram';
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly maxBackoffMs = 60_000;

  private readonly opts: TelegramSenseOptions;
  private readonly longPollSeconds: number;
  private readonly offsetPath?: string;
  private readonly botId: string;
  private offset?: number;

  constructor(opts: TelegramSenseOptions) {
    if (!opts.token) throw new Error('TelegramSense requires a bot token');
    this.opts = opts;
    this.id = opts.id ?? 'telegram';
    this.longPollSeconds = opts.longPollSeconds ?? 25;
    this.intervalMs = opts.intervalMs ?? (this.longPollSeconds > 0 ? 1000 : 5000);
    this.timeoutMs = (this.longPollSeconds + 15) * 1000;
    this.botId = opts.token.split(':')[0];
    if (opts.stateDir) {
      this.offsetPath = path.join(opts.stateDir, 'telegram-offset.json');
      const saved = readJsonFile<{ botId?: string; offset?: number }>(this.offsetPath);
      if (saved?.botId === this.botId && typeof saved.offset === 'number') {
        this.offset = saved.offset;
      }
    }
  }

  async poll(ctx: SensePollContext): Promise<V3Event[]> {
    const timeout = ctx.immediate ? 0 : this.longPollSeconds;
    const updates = await callTelegram<TelegramUpdate[]>(
      this.opts,
      'getUpdates',
      {
        ...(this.offset !== undefined ? { offset: this.offset } : {}),
        timeout,
        allowed_updates: ['message'],
      },
      { timeoutMs: (timeout + 10) * 1000, signal: ctx.signal },
    );
    if (!Array.isArray(updates)) throw new SenseError('Telegram getUpdates returned no update list');

    const pending = (await this.opts.pendingApprovals?.()) ?? [];
    const { events, nextOffset } = parseTelegramUpdates(updates, { ...this.opts, pending });
    // Asking Telegram for the next offset confirms (deletes) these updates, so wait for delivery.
    if (nextOffset !== undefined) ctx.onDelivered(() => this.saveOffset(nextOffset));
    return events;
  }

  /** Sends to the owner chat. */
  sendMessage(
    text: string,
    opts?: { replyToMessageId?: number },
  ): Promise<{ messageIds: number[] }> {
    return sendTelegramMessage({
      ...this.opts,
      chatId: this.opts.ownerChatId,
      text,
      replyToMessageId: opts?.replyToMessageId,
    });
  }

  private saveOffset(offset: number): void {
    this.offset = offset;
    if (this.offsetPath) writeJsonAtomic(this.offsetPath, { botId: this.botId, offset });
  }
}
