import { describe, expect, it } from 'vitest';
import { createTelegram } from './telegram.ts';

const token = '123:fixture-secret';
const ownerChatId = 42;

function message(id: number, text: string, overrides: Record<string, unknown> = {}) {
  return {
    update_id: id,
    message: {
      message_id: id + 100,
      date: 1_700_000_000,
      chat: { id: ownerChatId, type: 'private' },
      from: { id: ownerChatId, is_bot: false },
      text,
      ...overrides,
    },
  };
}

function fixture(results: Partial<Record<string, unknown>>, owner: number | null = ownerChatId) {
  const requests: { method: string; body: unknown }[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    const method = String(url).split('/').at(-1)!;
    expect(String(url)).toBe(`https://api.telegram.org/bot${token}/${method}`);
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    requests.push({ method, body: JSON.parse(String(init?.body)) });
    return Response.json({ ok: true, result: results[method] });
  };
  return {
    telegram: createTelegram({
      token, fetcher, longPollSeconds: 3, ownerChatId: owner ?? undefined,
    }),
    requests,
  };
}

describe('Telegram', () => {
  it('probes bot identity and webhook status without exposing webhook details', async () => {
    const { telegram, requests } = fixture({
      getMe: { id: 123, is_bot: true, username: 'fixture_bot' },
      getWebhookInfo: { url: 'https://example.com/private' },
    });
    expect(await telegram.probe()).toEqual({ botId: '123', webhookActive: true });
    expect(requests).toEqual([
      { method: 'getMe', body: {} },
      { method: 'getWebhookInfo', body: {} },
    ]);
  });

  it('authorizes only the configured human private chat and advances past ignored updates', async () => {
    const { telegram } = fixture({
      getUpdates: [
        message(9, '/deny ticket-2'),
        message(3, '/approve foreign', { from: { id: 8, is_bot: false } }),
        message(4, '/approve group', { chat: { id: ownerChatId, type: 'group' } }),
        message(5, '/approve forwarded', { forward_origin: {} }),
        message(6, 'Owner message'),
        message(7, '/correct decision-1 Adjust the title'),
        message(8, '/approve ticket-1'),
        message(8, '/approve ticket-1'),
        message(10, 'Another private chat', {
          chat: { id: 8, type: 'private' }, from: { id: 8, is_bot: false },
        }),
        message(11, 'Bot', { from: { id: ownerChatId, is_bot: true } }),
        { update_id: 12 },
      ],
    });
    const result = await telegram.poll(null);
    expect(result.cursor).toEqual({ botId: '123', nextOffset: 13 });
    expect(result.observations.map(({ title }) => title)).toEqual(['/approve forwarded', 'Owner message']);
    expect(result.observations[1]).toEqual({
      app: 'Telegram', title: 'Owner message', updateId: 6,
      messageId: 106, at: '2023-11-14T22:13:20.000Z',
    });
    expect(result.controls).toMatchObject([
      { updateId: 7, kind: 'correction', decisionId: 'decision-1', text: 'Adjust the title' },
      { updateId: 8, kind: 'approval', approvalId: 'ticket-1', approved: true },
      { updateId: 9, kind: 'approval', approvalId: 'ticket-2', approved: false },
    ]);
  });

  it('replays with an unchanged caller cursor and acknowledges only an explicitly supplied cursor', async () => {
    const { telegram, requests } = fixture({ getUpdates: [message(10, 'Replay me')] });
    const first = await telegram.poll(null);
    expect(await telegram.poll(null)).toEqual(first);
    expect(await telegram.poll(first.cursor)).toEqual({ cursor: first.cursor, observations: [], controls: [] });
    await expect(telegram.poll({ botId: '456', nextOffset: 11 })).rejects.toThrow('Invalid Telegram cursor');
    expect(requests).toEqual([
      { method: 'getUpdates', body: { timeout: 3 } },
      { method: 'getUpdates', body: { timeout: 3 } },
      { method: 'getUpdates', body: { timeout: 3, offset: 11 } },
    ]);
  });

  it('discovers candidate IDs without acknowledging updates or returning message data', async () => {
    const { telegram, requests } = fixture({
      getUpdates: [
        message(1, 'private content'), message(2, 'duplicate sender'),
        message(3, 'group content', { chat: { id: -42, type: 'group' } }),
      ],
    }, null);
    expect(await telegram.discoverChatIds()).toEqual([ownerChatId]);
    await expect(telegram.poll(null)).rejects.toThrow('requires a configured owner');
    await expect(telegram.sendMessage('blocked')).rejects.toThrow('requires a configured owner');
    expect(requests).toEqual([{ method: 'getUpdates', body: { timeout: 0 } }]);
  });

  it('keeps credential-bearing response details, causes, and echoed text out of results', async () => {
    const apiError = createTelegram({
      token, ownerChatId,
      fetcher: async () => Response.json({ ok: false, error_code: 409, description: token }, { status: 409 }),
    });
    await expect(apiError.poll(null)).rejects.toThrow(/^Telegram getUpdates failed \(code 409\)$/);
    const networkError = createTelegram({
      token, ownerChatId,
      fetcher: async (url) => { throw new Error(String(url), { cause: token }); },
    });
    await expect(networkError.poll(null)).rejects.toThrow(/^Telegram getUpdates request failed$/);
    const { telegram } = fixture({ getUpdates: [message(1, `/correct decision-1 ${token}`)] });
    const result = await telegram.poll(null);
    expect(result.controls).toEqual([]);
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it('sends only by explicit request and only to the configured chat', async () => {
    const { telegram, requests } = fixture({ sendMessage: { message_id: 15 } });
    await expect(telegram.sendMessage(token)).rejects.toThrow('exclude the bot token');
    expect(await telegram.sendMessage('Hello')).toEqual({ messageId: 15 });
    expect(requests).toEqual([{ method: 'sendMessage', body: { chat_id: ownerChatId, text: 'Hello' } }]);
  });
});

it('accepts location and live location edits only from the configured owner', async () => {
  const location = { latitude: 40.7128, longitude: -74.006 };
  const live = message(2, '', { location, edit_date: 1_700_000_020 });
  const { telegram } = fixture({
    getUpdates: [
      message(1, '', { location }),
      { update_id: 2, edited_message: live.message },
      message(3, '', { location, from: { id: 51, is_bot: false } }),
    ],
  });
  const result = await telegram.poll(null);
  expect(result.observations).toMatchObject([
    { location: true, detail: 'Shared coordinates: 40.71280, -74.00600' },
    { location: true, backgroundLocation: true, at: '2023-11-14T22:13:40.000Z' },
  ]);
});
