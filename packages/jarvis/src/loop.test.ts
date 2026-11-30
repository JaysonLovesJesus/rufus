import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { correct, dispatchDecision, thinkOnce } from './loop.ts';
import { openState } from './state.ts';
import { setTrust } from './trust.ts';
import { connectedObserver } from './connect.ts';

const observation = { app: 'Editor', title: 'Release checklist' };
const guess = { doing: 'Editing', matters: 'Release readiness', jarvis: 'Offer a reminder' };
const proposal = { ...guess, action: { capability: 'mac.notify', argument: 'Review the checklist' } };
const signal = new AbortController().signal;
const digest = 'a'.repeat(64);

async function profile() {
  const directory = await mkdtemp(join(tmpdir(), 'rufus-v4-test-'));
  return { directory, state: openState(directory), cleanup: () => rm(directory, { recursive: true, force: true }) };
}

it('uses a correction on the next model call and recalls an exact owner-taught decision after reopening', async () => {
  const { directory, state, cleanup } = await profile();
  try {
    const think = vi.fn(async (_brief: unknown) => guess);
    const inputs = { state, observation, signal, think, rateLimit: false };
    const first = (await thinkOnce(inputs))!;
    correct(state, first.id, 'I was reviewing someone else’s checklist.');
    const second = (await thinkOnce(inputs))!;
    expect(think.mock.calls[1][0]).toMatchObject({
      recent: [{ correction: 'I was reviewing someone else’s checklist.' }],
    });
    const taught = { ...guess, doing: 'Reviewing', jarvis: 'Wait until asked' };
    correct(state, second.id, taught.jarvis, taught);
    const third = await thinkOnce({ ...inputs, state: openState(directory) });
    expect(third).toMatchObject({ modelCalled: false, guess: taught });
    expect(state.read().decisions.get(third!.id)?.learnedFrom).toBe(second.id);
    expect(think).toHaveBeenCalledTimes(2);
    correct(state, first.id, 'The situation changed. Use the latest checklist state.');
    const fourth = await thinkOnce(inputs);
    expect(fourth?.modelCalled).toBe(true);
    expect(think.mock.calls[2][0]).toMatchObject({ recent: [{ correction: 'The situation changed. Use the latest checklist state.' }, {}, {}] });
  } finally {
    await cleanup();
  }
});

it('keeps a pending model action across restarts and dispatches the approved effect once', async () => {
  const { directory, state, cleanup } = await profile();
  try {
    state.update(snapshot => ({
      event: { kind: 'trust', capability: 'mac.notify', grant: setTrust(snapshot.grants, 'mac.notify', 'ask', digest).get('mac.notify') },
      value: true,
    }));
    const first = (await thinkOnce({ state, observation, signal, think: async () => proposal, rateLimit: false }))!;
    const execute = vi.fn(async () => {});
    const action = { state, id: first.id, signal, digest, execute };
    expect(await dispatchDecision(action)).toBe('pending');
    expect(execute).not.toHaveBeenCalled();
    await expect(dispatchDecision({ ...action, digest: 'b'.repeat(64), approve: true })).rejects.toThrow('current behavior');
    const approved = { ...action, state: openState(directory), approve: true };
    const results = await Promise.all([dispatchDecision(approved), dispatchDecision(approved)]);
    expect(results).toEqual(['performed', undefined]);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith('/usr/bin/osascript', expect.arrayContaining(['Review the checklist']), signal);
    expect(state.read().actions.get(first.id)?.status).toBe('performed');
  } finally {
    await cleanup();
  }
});

it('reserves model calls across restarts and never stores screenshot contents', async () => {
  const { directory, state, cleanup } = await profile();
  try {
    const think = vi.fn(async () => guess);
    const input = { state, signal, observation, think, capture: async () => ({ mediaType: 'image/jpeg' as const, base64: 'secret' }) };
    const result = await thinkOnce(input);
    expect(result?.modelCalled).toBe(true);
    expect(await thinkOnce({ ...input, state: openState(directory) })).toBeUndefined();
    expect(JSON.stringify(state.read().decisions.get(result!.id))).not.toContain('secret');
    expect(think).toHaveBeenCalledTimes(1);
  } finally {
    await cleanup();
  }
});

it('resumes an unhandled source observation and consumes it after a decision', async () => {
  const { directory, state, cleanup } = await profile();
  try {
    const poll = vi.fn(async () => ({ cursor: 'cursor-1', observations: [observation] }));
    const sources = [{ id: 'fixture', poll }];
    const onError = vi.fn();
    const observe = connectedObserver({ state, sources, onError });
    await observe(signal);
    await vi.waitFor(() => expect(state.read().sources.get('fixture')?.cursor).toBe('cursor-1'));
    const restarted = connectedObserver({
      state: openState(directory),
      sources: [{ id: 'fixture', poll: async (cursor) => ({ cursor, observations: [] }) }],
      onError,
    });
    const saved = (await restarted(signal))!;
    expect(saved).toMatchObject({ app: 'Source: Editor', title: observation.title });
    await thinkOnce({ state, observation: saved, signal, think: async () => guess, rateLimit: false });
    expect(await restarted(signal)).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  } finally {
    await cleanup();
  }
});

it('answers each Telegram owner message in order and includes the prior exchange', async () => {
  const { state, cleanup } = await profile();
  try {
    const at = new Date().toISOString();
    const cursor = { botId: '123', nextOffset: 3 };
    const telegram = {
      poll: vi.fn().mockResolvedValue({ cursor, observations: [], controls: [] }).mockResolvedValueOnce({
        cursor, controls: [], observations: [
          { updateId: 1, messageId: 1, at, app: 'Telegram', title: 'My project is Rufus.' },
          { updateId: 2, messageId: 2, at, app: 'Telegram', title: 'What project did I mention?' },
        ],
      }),
      sendMessage: vi.fn(async (_text: string, _signal?: AbortSignal) => ({ messageId: 3 })),
      probe: vi.fn(),
      discoverChatIds: vi.fn(),
    };
    const observe = connectedObserver({ state, sources: [], telegram, pollMs: 0, onError: vi.fn() });
    await observe(signal);
    await vi.waitFor(() => expect(state.read().sources.get('telegram')?.inbox).toHaveLength(2));
    const first = (await observe(signal))!;
    await thinkOnce({ state, observation: first, signal, rateLimit: false,
      think: async () => ({ ...guess, reply: 'Got it. Your project is Rufus.' }) });
    const second = (await observe(signal))!;
    const think = vi.fn(async (_brief: unknown) => ({ ...guess, reply: 'You mentioned Rufus.' }));
    await thinkOnce({ state, observation: second, signal, think, rateLimit: false });
    expect(think.mock.calls[0][0]).toMatchObject({
      conversation: { turns: [{ owner: 'My project is Rufus.', rufus: 'Got it. Your project is Rufus.' }] },
      observation: { detail: 'What project did I mention?' },
    });
    await vi.waitFor(async () => {
      await observe(signal);
      expect(telegram.sendMessage.mock.calls).toEqual([
        ['Got it. Your project is Rufus.', signal], ['You mentioned Rufus.', signal],
      ]);
    });
    await observe(signal);
    expect(telegram.sendMessage).toHaveBeenCalledTimes(2);
  } finally {
    await cleanup();
  }
});

it('records direct owner goals when a model omits gap maintenance', async () => {
  const { state, cleanup } = await profile();
  try {
    const detail = 'I need to fix the receipt exporter. It currently emits duplicates.';
    const inputs = { state, observation: { ...observation, ownerChat: true as const, detail }, signal,
      think: async () => ({ ...guess, reply: 'Understood.' }), rateLimit: false };
    await thinkOnce(inputs);
    await thinkOnce(inputs);
    expect(state.read().tree.slice(1)).toMatchObject([{
      want: 'fix the receipt exporter', evidence: ['I need to fix the receipt exporter.'],
    }]);
  } finally {
    await cleanup();
  }
});
