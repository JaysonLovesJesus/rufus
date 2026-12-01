import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { claudeModel, firstWorking } from './command-model.ts';
import { createModel, type Model } from './providers.ts';

const answer = { doing: 'Reading', matters: 'Focus', jarvis: 'Wait' };
const signal = () => AbortSignal.timeout(5000);

/** A made-up AI program that saves what it was given. */
async function program(output: string, exit = 0) {
  const directory = await mkdtemp(join(tmpdir(), 'rufus-ai-test-'));
  const file = join(directory, 'fake ai');
  await writeFile(file, `#!${process.execPath}
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(join(directory, 'got.json'))}, JSON.stringify({ input: fs.readFileSync(0, 'utf8'), args: process.argv.slice(2), env: process.env }));
process.stdout.write(${JSON.stringify(output)});
process.exitCode = ${exit};
`);
  await chmod(file, 0o700);
  return {
    file, got: async () => JSON.parse(await readFile(join(directory, 'got.json'), 'utf8')),
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

it('works with any program and checks its answer', async () => {
  const good = await program('```json\n' + JSON.stringify({ ...answer, treePlan: {} }) + '\n```');
  const bad = await program('{"doing":"Reading"}');
  const limited = await program('You hit your limit. Private details.', 1);
  try {
    await expect(createModel(`command:${good.file}`).think({ activity: 'Reading' }, signal())).resolves.toEqual({ ...answer, treePlan: {} });
    expect((await good.got()).input).toMatch(/^You are Jarvis[\s\S]*\{"activity":"Reading"\}$/);
    await expect(createModel(`command:${bad.file}`).think({}, signal())).rejects.toThrow('JSON object');
    await expect(createModel(`command:${limited.file}`).think({}, signal())).rejects.toThrow(/^The AI program is rate limited\.$/);
    await expect(createModel('command:/does/not/exist').think({}, signal())).rejects.toThrow("isn't installed");
    await expect(createModel(`command:${bad.file}, command:${good.file}`).think({}, signal())).resolves.toMatchObject(answer);
    expect(() => createModel('codex-cli,other')).toThrow('Unknown');
    expect(() => createModel('command:relative')).toThrow('Unknown');
  } finally {
    await Promise.all([good, bad, limited].map(({ cleanup }) => cleanup()));
  }
});

it('uses the chosen Claude subscription without tools, extra context or API keys', async () => {
  const good = await program(JSON.stringify({ is_error: false, result: JSON.stringify(answer) }));
  const limited = await program(JSON.stringify({ is_error: true, result: "You've hit your limit" }));
  vi.stubEnv('ANTHROPIC_API_KEY', 'key');
  try {
    await expect(claudeModel('Instructions', good.file, '/accounts/one').think({ a: 1 }, signal())).resolves.toEqual(answer);
    const { input, args, env } = await good.got();
    expect(input).toBe('Instructions\n\nObservation data:\n{"a":1}');
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args).toEqual(expect.arrayContaining(['--safe-mode', '--strict-mcp-config', '--no-session-persistence']));
    expect(env.CLAUDE_CONFIG_DIR).toBe('/accounts/one');
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
    await expect(claudeModel('', limited.file).think({}, signal())).rejects.toThrow(/^Claude is rate limited\.$/);
    await expect(claudeModel('', good.file).think({ observation: { screenshot: {} } }, signal())).rejects.toThrow("can't see screenshots");
  } finally {
    vi.unstubAllEnvs();
    await Promise.all([good.cleanup(), limited.cleanup()]);
  }
});

it('tries the next provider, then goes back to the first one later', async () => {
  let time = 0;
  const first = { think: vi.fn<Model['think']>(async () => { throw new Error('First is rate limited.'); }) };
  const second = { think: vi.fn<Model['think']>(async () => 'second') };
  const model = firstWorking([first, second], () => time);
  expect(await model.think({}, signal())).toBe('second');
  expect(await model.think({}, signal())).toBe('second');
  expect(first.think).toHaveBeenCalledTimes(1);
  time = 10 * 60_000;
  first.think.mockResolvedValue('first');
  expect(await model.think({}, signal())).toBe('first');

  // Even if they've all failed, try them again.
  first.think.mockRejectedValue(new Error('First failed.'));
  second.think.mockRejectedValue(new Error('Second failed.'));
  await expect(model.think({}, signal())).rejects.toThrow('First failed. | Second failed.');
  second.think.mockResolvedValue('back');
  expect(await model.think({}, signal())).toBe('back');

  // If he's told to stop, don't start another provider.
  const controller = new AbortController();
  const stopped = new Error('Stopped');
  const next = vi.fn(async () => 'x');
  const stopping = firstWorking([{ think: async () => { controller.abort(stopped); throw new Error('x'); } }, { think: next }]);
  await expect(stopping.think({}, controller.signal)).rejects.toBe(stopped);
  expect(next).not.toHaveBeenCalled();
});
