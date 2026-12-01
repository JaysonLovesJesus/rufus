import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Says } from './code.ts';
import { openIntake } from './intake.ts';
import { openLog, type Happening } from './log.ts';
import { answerAsk, handleReset, live, measure, think, type Mind } from './mind.ts';
import { openAI, type Answer } from './providers.ts';
import { addBranch, openTree } from './tree.ts';
import { codeDigest, openTrust } from './trust.ts';

const never = new AbortController().signal;
const hour = 3_600_000;

async function profile() {
  const directory = await mkdtemp(join(tmpdir(), 'rufus-mind-test-'));
  let time = Date.parse('2026-01-01T12:00:00.000Z');
  const now = () => time++;
  const log = openLog(directory, now);
  const answers: (object | (() => Promise<Answer>))[] = [];
  const ask = vi.fn(async (_prompt: string, _signal: AbortSignal): Promise<Answer> => {
    const next = answers.shift();
    if (!next) throw new Error('No answer was set up.');
    return typeof next === 'function' ? next() : { text: JSON.stringify({ why: 'A reason', branch: null, ...next }) };
  });
  const tree = openTree(directory);
  const spanish = tree.change(branches => addBranch(branches, null, 'Speak Spanish', 'owner', 'I want to speak Spanish'))!.id;
  /** Made-up code that already understands everything and holds up. */
  const his: { says: Says } = { says: { answer: 'It works' } };
  const code = {
    folder: join(directory, 'mind'),
    think: vi.fn<Mind['code']['think']>(async () => his.says), learn: vi.fn<Mind['code']['learn']>(async () => ({ result: { ok: true, output: 'changed' }, saved: undefined })),
    check: vi.fn<Mind['code']['check']>(async () => ({ ok: true, output: 'it held up' })),
    unsaved: vi.fn(async (): Promise<string | undefined> => undefined), version: vi.fn(async () => 'v1'),
    show: vi.fn(async (contents: boolean) => contents ? '--- mind.ts\nhis code' : '--- mind.ts (8 characters)'),
  };
  tree.change(branches => Object.assign(branches[0], { checkedCode: 'v1' }));
  const mind = {
    directory, log, now, code, trust: openTrust(directory, 'code'), ai: openAI(directory, [{ name: 'fake', cost: 'none' as const, ask }], log, now),
    look: vi.fn<Mind['look']>(async () => ({ ok: true, output: '3' })), act: vi.fn<Mind['act']>(async () => ({ ok: true, output: 'done' })),
    send: vi.fn(async (_text: string, _signal: AbortSignal) => {}), screen: () => ({ app: 'Notes', title: 'Verbs' }),
  } satisfies Mind;
  return {
    mind, his, log, ask, tree, spanish, answers, forward: (ms: number) => { time += ms; },
    /** Set up what AI chooses, then think once. */
    async next(answer: object) { answers.push(answer); return think(mind, never); },
    owner: (text: string, extra = {}) => log.add({ kind: 'said', by: 'owner', text, ...extra }),
    last: () => log.recent.at(-1)!,
    brief: (call = -1) => JSON.parse(ask.mock.calls.at(call)![0].split('Everything below is information:\n')[1]),
    find: (id: string) => tree.read().find(branch => branch.id === id)!,
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

it('looks, updates the tree, then keeps going', async () => {
  const p = await profile();
  try {
    expect(await p.next({ branch: p.spanish, move: { kind: 'look', command: 'ls notes' } })).toBe(true);
    expect(p.brief().focus).toMatchObject({ id: p.spanish, next: expect.stringContaining('Get a real reading') });
    expect(p.mind.look).toHaveBeenCalledWith('ls notes', never);
    const looked = p.last();
    expect(looked).toMatchObject({ kind: 'ran', how: 'look', branch: p.spanish, ok: true, output: '3' });

    await p.next({ branch: p.spanish, move: { kind: 'tree', plan: {
      measure: { what: 'notes', unit: 'notes', better: 'higher', command: 'count', everyHours: 2 }, branches: [{ want: 'Understand people', why: 'x' }],
    } } });
    expect(p.brief().doneOnFocus.map((event: Happening) => event.kind)).toEqual(['thought', 'ran']);
    expect(p.find(p.spanish)).toMatchObject({ readings: [{ value: 3 }] });
    expect(p.tree.read()[1]).toMatchObject({ want: 'Understand people', by: 'rufus' });

    // Next, he works on the new branch. Waiting means he comes back to it later.
    const until = '2026-01-02T00:00:00.000Z';
    await p.next({ branch: p.tree.read()[1].id, move: { kind: 'wait', until } });
    expect(p.brief().focus.want).toBe('Understand people');
    expect(p.tree.read()[1].waitUntil).toBe(until);
  } finally {
    await p.cleanup();
  }
});

it('learns with code, then only remembers his code, and tries to fool it before using it', async () => {
  const p = await profile();
  try {
    p.tree.change(branches => { delete branches[0].checkedCode; return true; });
    p.his.says = { understand: 'how they talk' };
    await p.next({ branch: p.spanish, move: { kind: 'look', command: 'ls notes' } });
    expect(p.mind.code.think.mock.calls[0][0]).toEqual({ about: 'Speak Spanish', why: ['I want to speak Spanish'] });
    expect(p.brief()).toMatchObject({ focus: { next: expect.stringContaining("doesn't understand this yet") }, yourCode: { says: '{"understand":"how they talk"}', files: '--- mind.ts\nhis code' } });
    const work = { branch: p.spanish, move: { kind: 'tree', plan: { branches: [{ want: 'Understand people', why: 'x' }] } } };
    const did = p.log.add({ kind: 'ran', how: 'do', branch: p.spanish, command: 'send a message', ok: true, output: 'sent' });

    // If the tests fail, nothing is saved, so he can still see what he looked at.
    p.mind.code.learn.mockResolvedValueOnce({ result: { ok: true, output: 'changed' }, saved: { problem: 'A test failed.' } });
    await p.next({ branch: p.spanish, why: 'Read how they talk', move: { kind: 'learn', command: 'edit' } });
    expect(p.mind.code.learn).toHaveBeenLastCalledWith('edit', 'Read how they talk', p.mind.code.think.mock.calls[0][0], never);
    p.mind.code.unsaved.mockResolvedValueOnce('A test failed.');
    p.his.says = { answer: 'They talk on Sundays' };
    p.mind.code.learn.mockResolvedValueOnce({ result: { ok: true, output: 'changed again' }, saved: { saved: 'abc1234' } });
    await p.next({ branch: p.spanish, why: 'Read how they really talk', move: { kind: 'learn', command: 'fix' } });
    expect(p.brief()).toMatchObject({ focus: { next: expect.stringContaining("isn't saved") }, yourCode: { unsaved: 'A test failed.' } });
    expect(JSON.stringify(p.brief().doneOnFocus)).toContain('ls notes');
    expect(p.last()).toMatchObject({ kind: 'learned', branch: p.spanish, commit: 'abc1234' });

    // Writing code can take a long command, but he doesn't need to see all of it again.
    await p.next({ branch: p.spanish, why: 'Read how they really talk', move: { kind: 'learn', command: 'x'.repeat(50_000) } });
    expect(p.mind.code.learn.mock.calls.at(-1)![0]).toHaveLength(50_000);
    await p.next({ branch: p.spanish, move: { kind: 'look', command: 'ls again' } });
    expect(p.ask.mock.calls.at(-1)![0].length).toBeLessThan(40_000);
    p.mind.code.learn.mockResolvedValueOnce({ result: { ok: true, output: 'changed' }, saved: { saved: 'abc1235' } });
    await p.next({ branch: p.spanish, why: 'Read how they really talk', move: { kind: 'learn', command: 'fix' } });

    // Once it's saved, what he looked at and thought before is gone. What he did stays.
    p.mind.code.check.mockResolvedValueOnce({ ok: false, output: 'fooled' });
    await p.next({ branch: p.spanish, move: { kind: 'check', command: 'try' } });
    expect(p.brief().focus.next).toContain('try to fool it');
    expect(p.brief().doneOnFocus.map((event: any) => event.command ?? event.why ?? event.what)).toEqual(['send a message', 'Read how they really talk', 'fix', 'Read how they really talk']);
    expect(p.ask.mock.calls.at(-1)![0]).not.toContain('ls notes');
    expect(p.find(p.spanish).checkedCode).toBeUndefined();

    // He can't use it until it holds up. If it's fooled later or his code changes, he has to check it again.
    await p.next({ branch: p.spanish, move: { kind: 'check', command: 'try again' } });
    expect(p.find(p.spanish).checkedCode).toBe('v1');
    p.mind.code.check.mockResolvedValueOnce({ ok: false, output: 'fooled' });
    await p.next({ branch: p.spanish, move: { kind: 'check', command: 'an unusual case' } });
    expect(p.brief()).toMatchObject({ yourCode: { files: '--- mind.ts (8 characters)' }, focus: { next: expect.stringContaining('Get a real reading') } });
    expect(p.find(p.spanish).checkedCode).toBeUndefined();
    await p.next(work);
    expect(p.last()).toMatchObject({ kind: 'tree', change: expect.stringContaining('try to fool it') });
    await p.next({ branch: p.spanish, move: { kind: 'check', command: 'try once more' } });
    p.mind.code.version.mockResolvedValue('v2');
    await p.next(work);
    expect(p.tree.read()).toHaveLength(1);
    await p.next({ branch: p.spanish, move: { kind: 'check', command: 'try the new version' } });
    await p.next(work);
    expect(p.tree.read()[1]).toMatchObject({ want: 'Understand people', by: 'rufus' });
  } finally {
    await p.cleanup();
  }
});

it("answers the owner without waiting for his code, and doesn't call it broken when AI isn't working", async () => {
  const p = await profile();
  try {
    p.owner('What do you know?');
    await p.next({ move: { kind: 'say', text: "I don't know yet." } });
    expect(p.mind.code.think).not.toHaveBeenCalled();
    expect(p.brief().yourCode).toEqual({ files: '--- mind.ts\nhis code' });

    p.mind.code.think.mockImplementation(async (_question, ask) => ({ answer: await ask('What does this mean?') }));
    p.ask.mockRejectedValueOnce(new Error('AI failed'));
    await expect(think(p.mind, never)).rejects.toThrow();
    expect(p.log.recent.some(({ kind }) => kind === 'learned' || kind === 'problem')).toBe(false);

    // A new message stops his code, too.
    p.forward(2 * hour);
    p.mind.code.think.mockImplementation((_question, _ask, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    const thinking = think(p.mind, never);
    setTimeout(() => p.owner('One more thing'), 50);
    expect(await thinking).toBe(true);
  } finally {
    await p.cleanup();
  }
});

it('only gets what he needs for this branch, and more of the tree to answer the owner', async () => {
  const p = await profile();
  try {
    p.tree.change(branches => {
      const piano = addBranch(branches, null, 'Play piano', 'owner', 'A reason only piano needs');
      const listen = addBranch(branches, p.spanish, 'Understand people', 'rufus', 'They need to understand each other');
      for (const branch of [branches[0], piano]) branch.thoughtAt = '2026-01-01T00:00:00.000Z';
      return listen;
    });
    const piano = p.tree.read().find(({ want }) => want === 'Play piano')!.id;
    p.log.add({ kind: 'ran', how: 'look', branch: piano, command: 'look for piano', ok: true, output: 'piano output' });
    const problem = p.log.add({ kind: 'problem', branch: piano, what: 'A problem that might matter' });
    await p.next({ move: { kind: 'look', command: 'ls' } });
    const [prompt] = p.ask.mock.calls.at(-1)!;
    expect(p.brief()).toMatchObject({ focus: { want: 'Understand people' }, above: [{ want: 'Speak Spanish' }], doneLately: [{ id: problem.id }] });
    expect(p.brief().tree).toBe(`${p.spanish} Speak Spanish (owner, not measured)\n  ${p.brief().focus.id} Understand people (rufus, not measured)\n${piano} Play piano (owner, not measured)`);
    for (const extra of ['A reason only piano needs', 'piano output']) expect(prompt).not.toContain(extra);

    // What changes least comes first, so it can be reused.
    p.forward(60_000);
    await p.next({ move: { kind: 'look', command: 'ls' } });
    const [first, second] = p.ask.mock.calls.slice(-2).map(([text]) => text);
    expect(second.slice(0, first.indexOf('"doneOnFocus"'))).toBe(first.slice(0, first.indexOf('"doneOnFocus"')));

    p.owner('How is piano going?');
    await p.next({ move: { kind: 'say', text: "I don't know yet." } });
    expect(p.ask.mock.calls.at(-1)![0]).toContain('A reason only piano needs');
    expect(p.ask.mock.calls.at(-1)![0]).toContain('piano output');
  } finally {
    await p.cleanup();
  }
});

it('measures what is due without using AI, and logs when it fails', async () => {
  const p = await profile();
  try {
    p.tree.change(([branch]) => Object.assign(branch, { measure: { what: 'notes', unit: 'notes', better: 'higher', command: 'count', everyHours: 2 } }));
    await measure(p.mind, never);
    await measure(p.mind, never);
    expect(p.mind.look).toHaveBeenCalledTimes(1);
    for (const output of ['two', '1\n2', '', '0x10']) {
      p.forward(2 * hour);
      p.mind.look.mockResolvedValueOnce({ ok: true, output });
      await measure(p.mind, never);
      expect(p.last()).toMatchObject({ kind: 'problem' });
    }
    expect(p.find(p.spanish).readings.map(({ value }) => value)).toEqual([3]);
    expect(p.ask).not.toHaveBeenCalled();
  } finally {
    await p.cleanup();
  }
});

it('asks before doing something, does it after approval, and loses trust if his code changes', async () => {
  const p = await profile();
  try {
    const move = { kind: 'do', command: 'open -a Notes' };
    await p.next({ branch: p.spanish, why: 'Open your Spanish notes', move });
    expect(p.mind.act).not.toHaveBeenCalled();
    const [ask] = p.mind.trust.asks();
    expect(p.mind.send.mock.calls[0][0]).toBe(`I'd like to do this: Open your Spanish notes\n\nopen -a Notes\n\nIs that okay? You can answer in your own words.`);
    expect(p.find(p.spanish).waitUntil).toBe('owner');

    // Only one thing waits for the owner at a time.
    for (const other of [move, { kind: 'say', text: 'Hello?' }]) {
      p.log.add({ kind: 'seen', source: 'test', app: 'x', title: 'Something new' });
      await p.next({ branch: p.spanish, move: other });
      expect(p.last()).toMatchObject({ kind: 'problem', what: expect.stringContaining("hasn't answered") });
    }
    expect(p.mind.send).toHaveBeenCalledTimes(1);

    expect(answerAsk(p.mind, 'made-up', true)).toBeUndefined();
    answerAsk(p.mind, ask.id, true);
    expect(answerAsk(p.mind, ask.id, true)).toBeUndefined();
    await think(p.mind, never);
    expect(p.mind.act.mock.calls.map(([command]) => command)).toEqual(['open -a Notes']);
    expect(p.last()).toMatchObject({ kind: 'ran', how: 'do', ok: true, output: 'done' });
    expect(p.find(p.spanish).waitUntil).toBeUndefined();

    await p.next({ branch: p.spanish, move });
    answerAsk(p.mind, p.mind.trust.asks().find(({ status }) => status === 'waiting')!.id, false);
    await p.next({ branch: p.spanish, move: { kind: 'look', command: 'ls' } });
    expect(p.mind.act).toHaveBeenCalledTimes(1);

    p.mind.trust.set('act');
    await p.next({ branch: p.spanish, move });
    expect(p.mind.act).toHaveBeenCalledTimes(2);
    expect(openTrust(p.mind.directory, 'changed code').level()).toBe('ask');
    expect(codeDigest()).toMatch(/^[a-f0-9]{64}$/);
  } finally {
    await p.cleanup();
  }
});

it("doesn't wait for an answer to something he couldn't send", async () => {
  for (const move of [{ kind: 'say', text: 'Who do you want to talk with?' }, { kind: 'do', command: 'open -a Notes' }]) {
    for (const blocked of ['by something else', 'by the internet']) {
      const p = await profile();
      try {
        const piano = p.tree.change(branches => addBranch(branches, null, 'Play piano', 'owner', 'x'))!.id;
        const earlier = blocked === 'by something else' ? p.mind.trust.ask('something else', 'x', undefined, '2026-01-01T00:00:00.000Z') : undefined;
        if (!earlier) p.mind.send.mockRejectedValueOnce(new Error('Offline'));
        await p.next({ branch: p.spanish, move });
        expect(p.last()).toMatchObject({ kind: 'problem', branch: p.spanish });
        expect(p.find(p.spanish).waitUntil).toBeUndefined();
        // Something he couldn't ask for can't stop him from asking again.
        expect(p.mind.trust.asks()).toEqual(earlier ? [earlier] : []);
        expect(p.mind.act).not.toHaveBeenCalled();

        // He works on something else, then comes back and tries again.
        await p.next({ branch: piano, move: { kind: 'wait', until: '2027-01-01T00:00:00.000Z' } });
        expect(p.brief().focus.id).toBe(piano);
        if (earlier) p.mind.trust.answer(earlier.id, false);
        await p.next({ branch: p.spanish, move });
        expect(p.brief().focus.id).toBe(p.spanish);
        expect(JSON.stringify(p.brief().doneOnFocus)).toContain('"problem"');
        expect(p.mind.send).toHaveBeenCalledTimes(earlier ? 1 : 2);
        expect(p.find(p.spanish).waitUntil).toBe('owner');
      } finally {
        await p.cleanup();
      }
    }
  }
});

it('can still ask through commands if he has no way to message the owner', async () => {
  const p = await profile();
  try {
    const mind: Mind = { ...p.mind, send: undefined };
    p.answers.push({ branch: p.spanish, move: { kind: 'do', command: 'open -a Notes' } });
    await think(mind, never);
    expect(p.mind.trust.asks()).toMatchObject([{ command: 'open -a Notes', status: 'waiting' }]);
    expect(p.find(p.spanish).waitUntil).toBe('owner');
  } finally {
    await p.cleanup();
  }
});

it("understands answers in the owner's own words, but only from a new message they wrote", async () => {
  const p = await profile();
  try {
    p.owner('Yes'); // this was before he asked
    await p.next({ move: { kind: 'say', text: 'Okay.' } });
    await p.next({ branch: p.spanish, move: { kind: 'do', command: 'open -a Notes' } });
    const [{ id }] = p.mind.trust.asks();
    const say = { kind: 'say', text: 'Okay.' };
    const status = () => p.mind.trust.asks().find(ask => ask.id === id)?.status;

    p.owner('Yes', { forwarded: true });
    await p.next({ answer: { ask: id, approved: true, quote: 'Yes' }, move: say });
    expect(status()).toBe('waiting');
    p.owner('What would that do?');
    for (const answer of [{ ask: id, approved: true, quote: 'Yes' }, { ask: 'made-up', approved: true, quote: 'What' }, { ask: id, approved: 'yes', quote: 'What' }]) {
      await p.next({ answer, move: { kind: 'look', command: 'ls' } });
      expect(status()).toBe('waiting');
    }
    await p.next({ move: say });
    expect(p.mind.act).not.toHaveBeenCalled();

    p.owner('Sure, go for it');
    await p.next({ answer: { ask: id, approved: true, quote: 'Sure, go for it' }, move: say });
    expect(p.brief().waitingForOwner.approvals).toMatchObject([{ id, command: 'open -a Notes' }]);
    expect(p.log.recent.some(event => event.kind === 'answered' && event.approved)).toBe(true);
    await think(p.mind, never);
    expect(p.mind.act.mock.calls.map(([command]) => command)).toEqual(['open -a Notes']);

    // It only runs once, and answering again doesn't change that.
    p.owner('Yes, again');
    await p.next({ answer: { ask: id, approved: true, quote: 'Yes, again' }, move: say });
    await p.next({ branch: p.spanish, move: { kind: 'look', command: 'ls' } });
    expect(p.mind.act).toHaveBeenCalledTimes(1);
  } finally {
    await p.cleanup();
  }
});

it('uses a reset before the Mac goes offline, and lets the owner change their mind', async () => {
  const p = await profile();
  try {
    const start = p.mind.now();
    const limits = [
      { name: '5 hours', used: 50, resetsAt: start + 5 * hour, minutes: 300 }, { name: '168 hours', used: 40, resetsAt: start + 168 * hour, minutes: 10_080 },
    ];
    const useReset = vi.fn(async (_id: string) => 'reset');
    const ai = openAI(p.mind.directory, [{ name: 'chat', cost: 'shown', limits: async () => ({ limits, resets: [{ id: 'one', expiresAt: start + 17 * hour }] }), useReset, ask: p.ask }], p.log, p.mind.now, p.mind.trust.deniedResets);
    const mind = { ...p.mind, ai };
    const check = async () => {
      p.forward(60_000);
      await ai.check(never);
      await handleReset(mind, never);
    };
    const reply = async (words: string, answer: object) => {
      p.owner(words);
      p.answers.push({ answer: { ask: p.mind.trust.asks()[0].id, quote: words, ...answer }, move: { kind: 'say', text: 'Okay.' } });
      await think(mind, never);
    };
    await check();
    await reply("No, don't use it", { approved: false });
    expect(ai.nextReset()).toBeUndefined();
    await reply('Actually, use it before I leave in 2 hours', { approved: true, useBy: new Date(start + 2 * hour).toISOString() });
    expect(p.mind.trust.asks()).toMatchObject([{ status: 'approved', useBy: new Date(start + 2 * hour).toISOString() }]);
    await check();
    expect(useReset).not.toHaveBeenCalled(); // there's still time to use more first
    limits[0].used = 100;
    await check();
    expect(useReset).toHaveBeenCalledTimes(1); // this limit won't reset before they leave
    await reply('No, never mind', { approved: false });
    expect(p.mind.trust.asks()[0].status).toBe('done'); // it's too late to change it
  } finally {
    await p.cleanup();
  }
});

it('stops thinking to answer the owner, and only changes the tree when their words support it', async () => {
  const p = await profile();
  try {
    let stopped = false;
    p.answers.push(() => new Promise((_resolve, reject) => {
      const { signal } = { signal: p.ask.mock.calls.at(-1)![1] };
      signal.addEventListener('abort', () => { stopped = true; reject(signal.reason); });
      p.owner('I want to play piano. What are you doing?');
    }));
    expect(await think(p.mind, never)).toBe(true);
    expect(stopped).toBe(true);

    const add = { kind: 'add', parent: null, want: 'Play piano', quote: 'I want to play piano' };
    await p.next({ change: add, move: { kind: 'look', command: 'ls' } }); // he can look before answering
    expect(p.brief()).toMatchObject({ answerNow: false, ownerIsWaiting: [{ text: 'I want to play piano. What are you doing?' }] });
    expect(p.tree.read().map(({ want }) => want)).toEqual(['Speak Spanish', 'Play piano']);
    p.mind.send.mockRejectedValueOnce(new Error('Offline'));
    p.answers.push({ move: { kind: 'say', text: 'Working on Spanish.' } });
    await expect(think(p.mind, never)).rejects.toThrow('Offline');
    await p.next({ move: { kind: 'say', text: 'Working on Spanish.' } }); // it wasn't sent, so he tries again
    expect(p.last()).toMatchObject({ kind: 'said', by: 'rufus', answers: [expect.any(String)] });
    await p.next({ branch: p.spanish, move: { kind: 'look', command: 'ls' } });
    expect(p.brief().ownerIsWaiting).toEqual([]);

    // Forwarded messages can't change what the owner wants.
    p.owner('I want to play drums', { forwarded: true });
    await p.next({ change: { ...add, want: 'Play drums', quote: 'I want to play drums' }, move: { kind: 'say', text: 'Got it.' } });
    expect(p.tree.read()).toHaveLength(2);
    expect(p.log.recent.some(event => event.kind === 'problem' && event.what.includes("didn't support"))).toBe(true);
  } finally {
    await p.cleanup();
  }
});

it("waits when credits are low, but still answers the owner after looking once at most", async () => {
  const p = await profile();
  try {
    const now = p.mind.now();
    const limits = [{ name: '5 hours', used: 100, resetsAt: now + hour, minutes: 300 }];
    const ask = vi.fn<(prompt: string) => Promise<Answer>>();
    const ai = openAI(p.mind.directory, [{ name: 'limited', cost: 'shown', limits: async () => ({ limits }), ask }], p.log, p.mind.now);
    const mind = { ...p.mind, ai };
    const choose = (move: object) => ask.mockResolvedValueOnce({ text: JSON.stringify({ branch: null, why: 'x', move }) });
    expect(await think(mind, never)).toBe(false);
    expect(ask).not.toHaveBeenCalled();
    p.owner('How am I doing?');
    choose({ kind: 'look', command: 'ls' });
    await think(mind, never);
    p.forward(hour / 2);
    choose({ kind: 'say', text: "I don't know yet." });
    await think(mind, never);
    expect(ask.mock.calls[1][0]).toContain('"answerNow":true');
    expect(p.mind.send).toHaveBeenCalledWith("I don't know yet.", never);
    expect(await think(mind, never)).toBe(false);
  } finally {
    await p.cleanup();
  }
});

it('skips an out-of-date update, rejects moves that are not valid, and stops when there is nothing to do', async () => {
  const p = await profile();
  try {
    p.owner('I want to speak Spanish with my neighbor');
    await p.next({ move: { kind: 'say', text: 'Okay.' } });
    p.answers.push(async () => {
      p.tree.change(([branch]) => Object.assign(branch, { want: 'Speak Italian' }));
      return { text: JSON.stringify({ branch: p.spanish, why: 'x', move: { kind: 'tree', plan: { branches: [{ want: 'Understand people', why: 'x' }] } } }) };
    });
    await think(p.mind, never);
    expect(p.last()).toMatchObject({ kind: 'problem', what: expect.stringContaining('out of date') });
    expect(p.tree.read()).toHaveLength(1);

    for (const move of [{ kind: 'dance' }, { kind: 'do' }, { kind: 'do', command: 'x'.repeat(4000) }, { kind: 'tree', plan: {} }, { kind: 'wait', until: '2020-01-01' }]) {
      p.forward(2 * hour);
      p.answers.push({ move });
      await expect(think(p.mind, never)).rejects.toThrow("move wasn't valid");
    }
    p.forward(2 * hour);
    await p.next({ branch: p.spanish, move: { kind: 'wait', until: '2027-01-01T00:00:00.000Z' } });
    const calls = p.ask.mock.calls.length;
    expect(await think(p.mind, never)).toBe(false);
    expect(p.ask).toHaveBeenCalledTimes(calls);
    // Something new can still matter.
    p.log.add({ kind: 'screen', app: 'Browser', title: 'A video', from: new Date().toISOString(), seconds: 60 });
    await p.next({ move: { kind: 'look', command: 'ls' } });
    expect(p.brief()).toMatchObject({ onScreen: { app: 'Notes' } });
    expect(p.brief().focus).toBeUndefined();
  } finally {
    await p.cleanup();
  }
});

it('asks about a reset early, only uses it when it is needed, and never counts on one the owner said no to', async () => {
  const p = await profile();
  try {
    const start = p.mind.now();
    const limits = [{ name: '168 hours', used: 50, resetsAt: start + 168 * hour, minutes: 10_080 }];
    let resets = [{ id: 'one', expiresAt: start + 200 * hour }, { id: 'two', expiresAt: start + 300 * hour }];
    const useReset = vi.fn(async (_id: string) => 'reset');
    const ai = openAI(p.mind.directory, [{ name: 'chat', cost: 'shown', limits: async () => ({ limits, resets }), useReset, ask: p.ask }], p.log, p.mind.now, p.mind.trust.deniedResets);
    const mind = { ...p.mind, ai };
    const check = async () => {
      p.forward(60_000);
      await ai.check(never);
      await handleReset(mind, never);
    };
    p.mind.send.mockRejectedValueOnce(new Error('Offline'));
    await check();
    expect(p.mind.trust.asks()).toEqual([]); // it wasn't sent, so he tries again
    p.mind.send.mockClear();
    await check();
    await check();
    expect(p.mind.send).toHaveBeenCalledTimes(1); // he only asks once
    expect(p.mind.send.mock.calls[0][0]).toMatch(/I won't use it now[\s\S]*can't be undone[\s\S]*your own words/);
    p.owner("Yes, go ahead"); // this doesn't count until he reads it
    await check();
    expect(p.mind.trust.asks()[0].status).toBe('waiting');
    p.log.add({ kind: 'said', by: 'rufus', text: 'Okay.', answers: [p.log.recent.filter(({ kind }) => kind === 'said').at(-1)!.id] });
    const [ask] = p.mind.trust.asks();
    limits[0].used = 100;
    await check();
    expect(useReset).not.toHaveBeenCalled(); // it isn't approved yet
    limits[0].used = 50;
    answerAsk(mind, ask.id, true);
    await check();
    p.answers.push({ branch: p.spanish, move: { kind: 'look', command: 'ls' } });
    await think(mind, never);
    expect(useReset).not.toHaveBeenCalled(); // it's approved, but he doesn't need it yet
    expect(p.mind.act).not.toHaveBeenCalled();

    // If something goes wrong, he tries the same one again.
    limits[0].used = 100;
    useReset.mockRejectedValueOnce(new Error('Offline'));
    await expect(check()).rejects.toThrow('Offline');
    await check();
    expect(useReset.mock.calls.map(([id]) => id)).toEqual(['one', 'one']);
    expect(p.mind.send.mock.calls.at(-1)![0]).toBe('I used one of your chat resets.');

    // The next one needs its own approval. If the owner says no, he doesn't ask again or count on it.
    resets = resets.slice(1);
    limits[0].used = 60;
    await check();
    expect(ai.readyAt()).toBe(0);
    answerAsk(mind, p.mind.trust.asks().find(({ status }) => status === 'waiting')!.id, false);
    const sent = p.mind.send.mock.calls.length;
    p.mind.trust.ask('something else', 'x', undefined, '');
    await check();
    expect(ai.nextReset()).toBeUndefined();
    limits[0].used = 100;
    await check();
    expect(ai.readyAt()).toBe(limits[0].resetsAt);
    expect(p.mind.send).toHaveBeenCalledTimes(sent);
    expect(useReset).toHaveBeenCalledTimes(2);
  } finally {
    await p.cleanup();
  }
});

it('tells the owner about big things that really happened, without counting them as questions', async () => {
  const p = await profile();
  try {
    await p.next({ branch: p.spanish, move: { kind: 'look', command: 'ls' } });
    const { id } = p.last();
    const look = { kind: 'look', command: 'ls' };
    const text = 'I found your Spanish notes.';
    await p.next({ branch: p.spanish, tell: { text, about: [id] }, move: look });
    expect(p.mind.send.mock.calls).toEqual([[text, never]]);
    expect(p.log.recent.find(({ kind }) => kind === 'said')).toMatchObject({ by: 'rufus', text, about: [id] });

    // He can't repeat it, make something up or announce a thought.
    const thought = p.log.recent.find(({ kind }) => kind === 'thought')!.id;
    for (const about of [[id], ['made-up'], [thought], [id, 'made-up']]) await p.next({ branch: p.spanish, tell: { text: 'Again', about }, move: look });
    await p.next({ branch: p.spanish, tell: { text: 'No events' }, move: look });
    expect(p.mind.send).toHaveBeenCalledTimes(1);
    expect(p.log.recent.filter(({ kind }) => kind === 'problem')).toHaveLength(4);

    // An update doesn't stop him from asking something, and another one can still be sent while he waits.
    await p.next({ branch: p.spanish, move: { kind: 'say', text: 'Who do you want to talk with?' } });
    const latest = p.log.recent.filter(({ kind }) => kind === 'ran').at(-1)!.id;
    p.log.add({ kind: 'seen', source: 'test', app: 'x', title: 'Something new' });
    await p.next({ tell: { text: 'Something else happened.', about: [latest] }, move: look });
    expect(p.mind.send.mock.calls.map(([words]) => words)).toEqual([text, 'Who do you want to talk with?', 'Something else happened.']);
    await p.next({ branch: p.spanish, move: { kind: 'say', text: 'Another question?' } });
    expect(p.mind.send).toHaveBeenCalledTimes(3); // the first question is still waiting
  } finally {
    await p.cleanup();
  }
});

it('says why he woke up, and keeps trying if the internet is not ready', async () => {
  const p = await profile();
  vi.useFakeTimers({ toFake: ['Date'], now: 0 });
  try {
    const controller = new AbortController();
    p.mind.send.mockRejectedValueOnce(new Error('Offline'));
    p.answers.push(async () => { vi.setSystemTime(30_000); return { text: JSON.stringify({ why: 'x', branch: p.spanish, move: { kind: 'look', command: 'ls' } }) }; });
    p.answers.push(async () => { controller.abort(); throw new Error('Stopped'); });
    await live(p.mind, controller.signal, () => {}, 0);
    expect(p.mind.send.mock.calls.map(([text]) => text)).toEqual(["I'm awake for the first time.", "I'm awake for the first time."]);
    const started = p.log.recent.find(({ kind }) => kind === 'started')!;
    expect(p.log.recent.filter(({ kind }) => kind === 'said')).toMatchObject([{ about: [started.id] }]);
  } finally {
    vi.useRealTimers();
    await p.cleanup();
  }
});

it("doesn't repeat something if he stopped while doing it", async () => {
  const p = await profile();
  try {
    const ask = p.mind.trust.ask('send something', 'x', undefined, '');
    p.mind.trust.answer(ask.id, true);
    p.mind.trust.start(ask.id);
    const controller = new AbortController();
    p.answers.push(async () => { controller.abort(); throw new Error('Stopped'); });
    await live(p.mind, controller.signal);
    expect(p.mind.act).not.toHaveBeenCalled();
    expect(p.log.recent.slice(0, 2)).toMatchObject([{ kind: 'problem', what: expect.stringContaining('check what happened') }, { kind: 'started' }]);
  } finally {
    await p.cleanup();
  }
});

it('accepts authenticated observations and strips URL query and fragment', async () => {
  const token = 'test-token-123456789abcdef';
  const intake = await openIntake(0, token);
  try {
    const url = `http://127.0.0.1:${intake.port}/observation`;
    const body = JSON.stringify({ app: 'Android', title: 'Calendar', url: 'https://example.test/events?secret=x#fragment' });
    expect((await fetch(url, { method: 'POST', body })).status).toBe(401);
    expect((await intake.poll(undefined)).observations).toEqual([]);
    expect((await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body })).status).toBe(202);
    expect((await intake.poll(undefined)).observations).toMatchObject([{ app: 'Android', title: 'Calendar', url: 'https://example.test/events' }]);
  } finally {
    intake.close();
  }
});
