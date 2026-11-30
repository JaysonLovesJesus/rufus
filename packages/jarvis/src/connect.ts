import { randomUUID } from 'node:crypto';
import { correct, dispatchDecision } from './loop.ts';
import type { Observation } from './mind.ts';
import type { PollingSource } from './sources.ts';
import type { openState } from './state.ts';
import type { createTelegram, TelegramCursor } from './telegram.ts';

type State = ReturnType<typeof openState>;

export function connectedObserver(options: {
  state: State;
  sources: PollingSource[];
  telegram?: ReturnType<typeof createTelegram>;
  desktop?: (signal: AbortSignal) => Promise<Observation | null>;
  onError: (message: string) => void;
  pollMs?: number;
}) {
  const { state, telegram } = options;
  let nextPoll = 0;
  let pending: Promise<void> | undefined;
  let desktopError = false;

  async function poll(signal: AbortSignal) {
    const previous = state.read().sources;
    await Promise.all([
      ...options.sources.map(async source => {
        try {
          const result = await source.poll(previous.get(source.id)?.cursor, signal);
          signal.throwIfAborted();
          persist(source.id, result.cursor, result.observations.at(-1));
        } catch {
          if (!signal.aborted) options.onError(`Source ${source.id.split(':')[0]} unavailable.`);
        }
      }),
      (async () => {
        if (!telegram) return;
        try {
          const cursor = previous.get('telegram')?.cursor as TelegramCursor | undefined;
          const result = await telegram.poll(cursor, signal);
          for (const control of result.controls) {
            signal.throwIfAborted();
            if (Math.abs(Date.now() - Date.parse(control.at)) > 900_000) continue;
            try {
              if (control.kind === 'correction') correct(state, control.decisionId, control.text);
              else if (control.kind === 'approval') await dispatchDecision({
                state, id: control.approvalId, signal, approve: control.approved, dismiss: !control.approved,
              });
              else {
                const id = `${result.cursor?.botId}:${control.updateId}`;
                const response = state.update(snapshot => {
                  if (snapshot.telegramReplies.has(id)) return;
                  const pending = [...snapshot.actions].filter(([, action]) => action.status === 'pending');
                  const value = control.kind === 'status'
                    ? `Rufus is running. ${snapshot.decisions.size} decisions saved. ${pending.length} actions awaiting approval.`
                    : pending.slice(-8).map(([id]) => {
                      const action = snapshot.decisions.get(id)?.guess.action;
                      return `${action?.capability ?? 'Action'}: ${action?.argument.slice(0, 200) ?? ''}\n/approve ${id} · /deny ${id}`;
                    }).join('\n\n') || 'No actions awaiting approval.';
                  return { event: { kind: 'telegram-reply', id }, value };
                });
                if (response) await sendAndRecord(state, telegram, id, response, signal);
              }
            } catch {
              options.onError('Telegram command could not be applied.');
            }
          }
          signal.throwIfAborted();
          state.update(snapshot => {
            const prior = snapshot.sources.get('telegram');
            const inbox = (prior?.inbox ?? []).filter(item => isRecent(item.observedAt) &&
              ![...snapshot.decisions.values()].some(decision => decision.observation.sourceEventId === item.sourceEventId));
            let location = prior?.observation;
            for (const message of result.observations) {
              const sourceEventId = `telegram:${result.cursor?.botId}:${message.updateId}`;
              if (!isRecent(message.at) || inbox.some(item => item.sourceEventId === sourceEventId)) continue;
              const received: Observation = { app: 'Source: Telegram', title: message.location ? 'Shared location' : 'Owner message',
                detail: (message.detail ?? message.title).slice(0, 1500), observedAt: message.at, sourceEventId,
                location: message.location, forwarded: message.forwarded };
              if (message.location) location = received;
              if (!message.backgroundLocation) inbox.push({ ...received, ownerChat: true });
            }
            if (JSON.stringify(prior?.cursor) === JSON.stringify(result.cursor)
              && JSON.stringify(prior?.inbox) === JSON.stringify(inbox) && location === prior?.observation) return;
            return { event: { kind: 'source', id: 'telegram', cursor: result.cursor, inbox, observation: location }, value: true };
          });
          await deliverTelegramReplies(state, telegram, signal);
        } catch {
          if (!signal.aborted) options.onError('Telegram unavailable. Check credentials and any other active bot runner.');
        }
      })(),
    ]);
  }

  function persist(id: string, cursor: unknown, incoming?: Observation) {
    state.update(snapshot => {
      const previous = snapshot.sources.get(id);
      const observation = incoming
        ? { ...incoming, app: 'Source: ' + incoming.app, observedAt: new Date().toISOString(), sourceEventId: randomUUID() }
        : previous?.observation;
      if (JSON.stringify(cursor) === JSON.stringify(previous?.cursor) && observation === previous?.observation) return;
      return { event: { kind: 'source', id, cursor, observation }, value: undefined };
    });
  }

  return async function observe(signal: AbortSignal) {
    if (!pending && Date.now() >= nextPoll) {
      nextPoll = Date.now() + (options.pollMs ?? 15_000);
      pending = poll(signal).catch(() => {
        if (!signal.aborted) options.onError('Could not save source updates.');
      }).finally(() => { pending = undefined; });
    }
    const snapshot = state.read();
    const handled = new Set([...snapshot.decisions.values()].map(decision => decision.observation.sourceEventId)
      .filter(Boolean));
    const chat = snapshot.sources.get('telegram')?.inbox?.find(item =>
      isRecent(item.observedAt) && !handled.has(item.sourceEventId));
    if (chat && telegram) return chat;
    const candidates = [...snapshot.sources.values()].flatMap(source => source.observation ? [source.observation] : [])
      .filter(observation => observation.observedAt && (!observation.location || isRecent(observation.observedAt))
        && !handled.has(observation.sourceEventId));
    const next = candidates.sort((a, b) => a.observedAt!.localeCompare(b.observedAt!))[0];
    if (next) return next;
    try {
      const observation = await options.desktop?.(signal);
      desktopError = false;
      return observation ?? null;
    } catch {
      if (!desktopError && !signal.aborted) options.onError('Desktop observation unavailable.');
      desktopError = true;
      return null;
    }
  };
}

function isRecent(at?: string) {
  return at !== undefined && Math.abs(Date.now() - Date.parse(at)) < 900_000;
}

async function deliverTelegramReplies(state: State, telegram: ReturnType<typeof createTelegram>, signal: AbortSignal) {
  for (const [decisionId, decision] of state.read().decisions) {
    const { sourceEventId, ownerChat, observedAt } = decision.observation;
    const reply = decision.guess.reply;
    if (!ownerChat || !sourceEventId || !reply || !isRecent(observedAt)) continue;
    const message = state.update(snapshot => {
      if (snapshot.telegramReplies.has(sourceEventId)) return;
      const action = snapshot.actions.get(decisionId)?.status;
      const value = action === 'pending' ? reply + `\n\nApprove with /approve ${decisionId}` : reply;
      return { event: { kind: 'telegram-reply', id: sourceEventId }, value };
    });
    if (message) await sendAndRecord(state, telegram, sourceEventId, message, signal);
  }
}

async function sendAndRecord(state: State, telegram: ReturnType<typeof createTelegram>, id: string, text: string, signal: AbortSignal) {
  const { messageId } = await telegram.sendMessage(text, signal);
  state.update(() => ({ event: { kind: 'telegram-reply', id, messageId }, value: messageId }));
}
