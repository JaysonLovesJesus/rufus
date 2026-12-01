import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { openLog } from './log.ts';
import { createModels, openAI, readJson, type Model } from './providers.ts';
import { keepStart, readClaudeLimits, readCodexUsage, readyAt, resetIsDue, usable, useCodexReset, type Limit } from './usage.ts';

const signal = () => AbortSignal.timeout(10_000);
const hour = 3_600_000;
const temporary = () => mkdtemp(join(tmpdir(), 'rufus-ai-test-'));
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

/** A made-up AI program that saves what it was given. */
async function program(directory: string, name: string, body: string) {
  const file = join(directory, name);
  await writeFile(file, `#!${process.execPath}\nconst fs = require('node:fs');\n${body}`);
  await chmod(file, 0o700);
  return file;
}

it("spreads out what's left until the reset, and slows down when the owner uses more", () => {
  const limit = (used: number, start?: Limit['start']): Limit => ({ name: '5 hours', used, resetsAt: 5 * hour, minutes: 300, start });
  // If 60% is already used after an hour, he can start now. The other 40% has to last 4 hours.
  const [first] = keepStart([limit(60)], [], hour);
  expect(first.start).toEqual({ at: hour, used: 60 });
  expect(readyAt([first], hour)).toBeLessThanOrEqual(hour);
  const [later] = keepStart([limit(70)], [first], 2 * hour);
  expect(later.start).toEqual(first.start); // a restart or new check doesn't start over
  expect(readyAt([later], 2 * hour)).toBe(2 * hour);
  expect(readyAt([limit(80, first.start)], 2 * hour)).toBe(3 * hour); // the owner used more
  expect(readyAt([limit(100, first.start)], 2 * hour)).toBe(5 * hour);
  expect(readyAt([limit(100, first.start)], 5 * hour)).toBe(0); // it reset
  expect(readyAt([first, limit(100)], hour)).toBe(5 * hour); // every limit has to have enough left
  expect(keepStart([{ ...limit(2), resetsAt: 10 * hour }], [later], 5 * hour)[0].start).toEqual({ at: 5 * hour, used: 2 });
  expect(keepStart([limit(5)], [later], 3 * hour)[0].start?.used).toBe(5); // the owner used a reset
});

it('uses as much as he wants while he has a reset, without wasting it', () => {
  const short = (used: number): Limit => ({ name: '5 hours', used, resetsAt: 5 * hour, minutes: 300, start: { at: 0, used: 0 } });
  const week = (used: number): Limit => ({ name: '168 hours', used, resetsAt: 168 * hour, minutes: 10_080, start: { at: 0, used: 0 } });
  expect(readyAt([short(90), week(90)], hour)).toBeGreaterThan(hour);
  expect(readyAt([short(90), week(90)], hour, true)).toBe(0);
  expect(readyAt([short(100), week(90)], hour, true)).toBe(5 * hour);
  // Once the resets are gone, he spreads out what's left from there. He doesn't have to make up for what he used.
  const during = keepStart([week(90)], [week(50)], 2 * hour, true);
  expect(readyAt(keepStart([week(90)], during, 3 * hour), 3 * hour)).toBeLessThanOrEqual(3 * hour);

  const later = { id: 'later', expiresAt: 50 * hour }, soon = { id: 'soon', expiresAt: 4 * hour };
  expect(usable([{ id: 'never' }, later, soon, { id: 'expired', expiresAt: hour }], hour).map(({ id }) => id)).toEqual(['soon', 'later', 'never']);
  expect(resetIsDue(later, [short(100), week(90)], hour)).toBe(false); // the short limit resets soon anyway
  expect(resetIsDue(later, [short(10), week(100)], hour)).toBe(true);
  expect(resetIsDue(soon, [short(10), week(5)], hour)).toBe(false); // use as much as possible first
  expect(resetIsDue(soon, [short(100), week(5)], hour)).toBe(true); // the short limit won't reset before this expires
  expect(resetIsDue(soon, [short(10), week(5)], 4 * hour - 15 * 60_000)).toBe(true); // this is the last chance
  expect(resetIsDue(soon, [short(0), week(0)], 4 * hour - 1)).toBe(false); // there's nothing to reset
  expect(resetIsDue(soon, [], hour)).toBe(false);
});

it('reads the real limits and resets, and never uses a second reset by accident', async () => {
  expect(readClaudeLimits({ unifiedWindows: { five_hour: { utilization: 0.72, resetsAt: 100 }, seven_day: { utilization: 0.34, resetsAt: 200 }, other: {} } })).toEqual([
    { name: '5 hours', used: 72, resetsAt: 100_000, minutes: 300 }, { name: '168 hours', used: 34, resetsAt: 200_000, minutes: 10_080 },
  ]);
  expect(readClaudeLimits(undefined)).toEqual([]);
  const directory = await temporary();
  try {
    const codex = await program(directory, 'codex', `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (id === 1) console.log('not json\\n' + JSON.stringify({ id, result: {} }));
      if (method === 'account/rateLimits/read') console.log(JSON.stringify({ id, result: { rateLimits: { primary: { usedPercent: 25, resetsAt: 100, windowDurationMins: 300 }, secondary: null },
        rateLimitResetCredits: { credits: [{ id: 'one', status: 'available', resetType: 'codexRateLimits', expiresAt: 200 }, { id: 'used', status: 'redeemed', resetType: 'codexRateLimits' }] } } }));
      if (method === 'account/rateLimitResetCredit/consume') {
        fs.appendFileSync(${JSON.stringify(join(directory, 'used'))}, line + '\\n');
        console.log(JSON.stringify({ id, result: { outcome: 'reset' } }));
      }
    });`);
    expect(await readCodexUsage(codex, signal())).toEqual({
      limits: [{ name: '5 hours', used: 25, resetsAt: 100_000, minutes: 300 }], resets: [{ id: 'one', expiresAt: 200_000 }],
    });
    for (const id of ['one', 'one', 'two']) expect(await useCodexReset(codex, id, signal())).toBe('reset');
    const used = (await readFile(join(directory, 'used'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).params);
    expect(used.map(({ creditId }) => creditId)).toEqual(['one', 'one', 'two']);
    expect(used[0].idempotencyKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect([used[1].idempotencyKey === used[0].idempotencyKey, used[2].idempotencyKey === used[0].idempotencyKey]).toEqual([true, false]);
    const broken = await program(directory, 'broken', 'process.exit(1)');
    await expect(readCodexUsage(broken, signal())).rejects.toThrow("didn't answer");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('works with subscriptions and any other program, without extra context or private errors', async () => {
  const directory = await temporary();
  try {
    const save = `fs.writeFileSync(${JSON.stringify(join(directory, 'got.json'))}, JSON.stringify({ input: fs.readFileSync(0, 'utf8'), args: process.argv.slice(2), env: process.env }));`;
    const got = async () => JSON.parse(await readFile(join(directory, 'got.json'), 'utf8'));
    const any = await program(directory, 'any ai', `${save} process.stdout.write('hello')`);
    expect(await createModels('command:' + any)[0].ask('A prompt', signal())).toEqual({ text: 'hello' });
    expect((await got()).input).toBe('A prompt');

    await program(directory, 'claude', `${save} for (const event of [
      { type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.5, resetsAt: 100 } } } },
      { type: 'result', is_error: false, result: 'hi', usage: { input_tokens: 2, cache_creation_input_tokens: 3, output_tokens: 4 } },
    ]) console.log(JSON.stringify(event));`);
    vi.stubEnv('PATH', directory);
    vi.stubEnv('ANTHROPIC_API_KEY', 'key');
    expect(await createModels('claude-cli', { claudeDir: '/accounts/one' })[0].ask('x', signal())).toMatchObject({ text: 'hi', input: 5, output: 4, limits: [{ used: 50 }] });
    const { args, env } = await got();
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).toEqual(expect.arrayContaining(['--safe-mode', '--strict-mcp-config', '--no-session-persistence']));
    expect(env.CLAUDE_CONFIG_DIR).toBe('/accounts/one');
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');

    const codex = await program(directory, 'codex', `${save} for (const event of [
      { type: 'item.completed', item: { type: 'agent_message', text: 'first' } }, { type: 'item.completed', item: { type: 'agent_message', text: 'last' } },
      { type: 'turn.completed', usage: { input_tokens: 7, output_tokens: 8 } },
    ]) console.log(JSON.stringify(event));`);
    expect(await createModels('codex-cli', { codexBin: codex })[0].ask('x', signal())).toEqual({ text: 'last', input: 7, output: 8 });
    expect((await got()).args).toEqual(expect.arrayContaining(['skills.include_instructions=false', 'agents.enabled=false', 'shell_tool']));
    const tool = await program(directory, 'tool', `console.log(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution' } })); console.log(JSON.stringify({ type: 'turn.completed' }));`);
    await expect(createModels('codex-cli', { codexBin: tool })[0].ask('x', signal())).rejects.toThrow("didn't give an answer");

    const limited = await program(directory, 'limited', `console.error('usage limit. Private details.'); process.exit(1)`);
    await expect(createModels('command:' + limited)[0].ask('x', signal())).rejects.toThrow(/^The AI program hit its limit\.$/);
    await expect(createModels('command:/does/not/exist')[0].ask('x', signal())).rejects.toThrow("isn't installed");
    expect(() => createModels('codex-cli,other')).toThrow('Unknown AI: other');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it.each([
  ['claude', { stop_reason: 'end_turn', content: [{ text: 'hi' }], usage: { input_tokens: 1, output_tokens: 2 } }],
  ['codex', { status: 'completed', output: [{ type: 'reasoning' }, { type: 'message', content: [{ text: 'hi' }] }], usage: { input_tokens: 1, output_tokens: 2 } }],
  ['gemini', { candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'no' }, { text: 'hi' }] } }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2 } }],
])("uses %s's API with only its own key and the prompt", async (name, response) => {
  const fetch = vi.fn(async (_url: string, _options: RequestInit) => Response.json(response));
  vi.stubGlobal('fetch', fetch);
  const [model] = createModels(name);
  vi.stubEnv('OPENAI_API_KEY', 'other');
  await expect(model.ask('A prompt', signal())).rejects.toThrow(`JARVIS_${name.toUpperCase()}_API_KEY`);
  vi.stubEnv(`JARVIS_${name.toUpperCase()}_API_KEY`, 'mine');
  expect(await model.ask('A prompt', signal())).toEqual({ text: 'hi', input: 1, output: 2 });
  expect(JSON.stringify(fetch.mock.calls[0][1].headers)).toContain('mine');
  expect(fetch.mock.calls[0][1].body).toContain('A prompt');
  fetch.mockResolvedValueOnce(new Response('Private details', { status: 500 }));
  await expect(model.ask('x', signal())).rejects.toThrow(`${name} failed (HTTP 500).`);
});

it('switches AI, tracks what each one uses and always lets the owner through', async () => {
  const directory = await temporary();
  try {
    let time = hour;
    const now = () => time;
    const log = openLog(directory, now);
    const limit = { name: '5 hours', used: 100, resetsAt: 5 * hour, minutes: 300 };
    const first = { name: 'first', cost: 'shown' as const, limits: vi.fn(async () => ({ limits: [limit] })), ask: vi.fn<Model['ask']>(async () => { throw new Error('first hit its limit.'); }) };
    const second = { name: 'second', cost: 'shown' as const, ask: vi.fn<Model['ask']>(async () => ({ text: 'bad' })) };
    const paid = { name: 'paid', cost: 'hidden' as const, ask: vi.fn<Model['ask']>(async () => ({ text: 'paid', input: 1, output: 2 })) };
    const ai = openAI(directory, [first, second, paid], log, now);
    const read = (text: string) => { if (text === 'bad') throw new Error('Bad answer.'); return text; };
    await ai.check(signal());
    await ai.check(signal());
    expect(first.limits).toHaveBeenCalledTimes(1); // checked at most once a minute

    // For the owner, he tries everything. A bad answer also makes him try the next one.
    expect(await ai.ask('x', true, signal(), read)).toEqual({ value: 'paid', provider: 'paid' });
    expect(log.recent.map(event => event.kind === 'ai' && [event.provider, event.ok])).toEqual([['first', false], ['second', false], ['paid', true]]);
    expect(log.recent.at(-1)).toMatchObject({ input: 1, output: 2 });

    // For himself, he doesn't use an AI that's at its limit, just failed or has a cost he can't see.
    expect(ai.readyAt()).toBe(time + 60_000);
    await expect(ai.ask('x', false, signal(), read)).rejects.toThrow("can't be used yet");
    expect(paid.ask).toHaveBeenCalledTimes(1);
    time += 60_000;
    second.ask.mockResolvedValueOnce({ text: 'good', limits: [{ ...limit, used: 50 }] });
    expect(await ai.ask('x', false, signal(), read)).toEqual({ value: 'good', provider: 'second' });
    // His pace is still saved after a restart.
    expect(openAI(directory, [first, second], log, now).limits()[1].limits[0].start).toEqual({ at: time, used: 50 });

    const controller = new AbortController();
    second.ask.mockImplementationOnce(async () => { controller.abort(new Error('Stopped')); throw new Error('x'); });
    await expect(ai.ask('x', false, controller.signal, read)).rejects.toThrow('Stopped');
    expect(readJson('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(() => readJson('nope')).toThrow('valid JSON');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
