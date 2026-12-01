import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runMeasure } from './measure.ts';

const seen = [
  { at: '2026-01-01T08:00:00.000Z', app: 'Notes', title: 'Verbs' },
  { at: '2026-01-02T08:00:00.000Z', app: 'Notes', title: 'Verbs' },
  { at: '2026-01-02T09:00:00.000Z', app: 'Music', title: 'A song' },
];
const now = '2026-01-03T00:00:00.000Z';
const time = [
  { hour: '2026-01-02T08:00:00.000Z', app: 'Browser', site: 'example.com', minutes: 20 },
  { hour: '2026-01-02T09:00:00.000Z', app: 'Browser', site: 'example.com', minutes: 10.5 },
];
const run = (body: string) => runMeasure(`function measure({ seen, time, now }) { ${body} }`, { seen, time }, now);
const canLockDown = process.allowedNodeEnvironmentFlags.has('--allow-net');

describe.runIf(canLockDown)('measurement code', () => {
  it('returns a real number from what Rufus has seen', async () => {
    expect(await run("return new Set(seen.filter(s => s.app === 'Notes').map(s => s.at.slice(0, 10))).size;")).toBe(2);
    expect(await run('return (Date.parse(now) - Date.parse(seen[0].at)) / 3600000;')).toBe(40);
    expect(await run("return time.filter(t => t.site === 'example.com').reduce((sum, t) => sum + t.minutes, 0);")).toBe(30.5);
    expect(await run('return 0;')).toBe(0);
    expect(await run('return -1.5;')).toBe(-1.5);
  });

  it("doesn't count anything else", async () => {
    for (const body of ['return null;', "return '5';", 'return NaN;', 'return Infinity;', 'throw new Error();', 'return {};', 'while (true) {}']) {
      expect(await run(body), body).toBeUndefined();
    }
    expect(await runMeasure('this is not code', { seen, time }, now)).toBeUndefined();
  }, 20_000);

  it("can't reach anything outside, even if the code gets past the first layer", async () => {
    // First layer: the code can't find anything outside.
    expect(await run("return typeof process === 'undefined' && typeof require === 'undefined' && typeof fetch === 'undefined' ? 1 : 0;")).toBe(1);
    expect(await run("return this.constructor.constructor('return process')() ? 1 : 0;")).toBeUndefined();
    expect(await run("return seen.constructor.constructor('return process')() ? 1 : 0;")).toBeUndefined();
    expect(await run("return import('node:fs') ? 1 : 0;").catch(() => undefined)).not.toBe(0);

    // Second layer: run code that already has full access to Node, using the same flags.
    const directory = mkdtempSync(join(tmpdir(), 'rufus-measure-'));
    const server = createServer(socket => { connections++; socket.destroy(); });
    let connections = 0;
    try {
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
      const { port } = server.address() as { port: number };
      const secret = join(directory, 'secret'), made = join(directory, 'made'), script = join(directory, 'script.mjs');
      writeFileSync(secret, 'x');
      const { spawn } = await import('node:child_process');
      const attempt = async (code: string, locked: boolean) => {
        writeFileSync(script, `${code}\nprocess.stdout.write('got out');`);
        const flags = locked ? ['--permission', `--allow-fs-read=${script}`] : [];
        return new Promise<string>(done => {
          const child = spawn(process.execPath, [...flags, script], { env: {}, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
          let output = '';
          child.stdout.on('data', chunk => { output += chunk; });
          child.on('close', () => done(output));
        });
      };
      const attempts = [
        `import { readFileSync } from 'node:fs'; readFileSync(${JSON.stringify(secret)});`,
        `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(made)}, 'x');`,
        "import { execFileSync } from 'node:child_process'; execFileSync('/usr/bin/true');",
        "import { Worker } from 'node:worker_threads'; new Worker('1', { eval: true });",
        `import { connect } from 'node:net'; await new Promise((ok, no) => connect(${port}, '127.0.0.1', ok).on('error', no));`,
        `await fetch('http://127.0.0.1:${port}').catch(error => { if (error.cause?.code === 'ERR_ACCESS_DENIED' || error.code === 'ERR_ACCESS_DENIED') throw error; });`,
      ];
      for (const code of attempts) {
        expect(await attempt(code, false), `works when it isn't locked down: ${code}`).toBe('got out');
      }
      expect(connections).toBe(2);
      rmSync(made);
      for (const code of attempts) expect(await attempt(code, true), `blocked: ${code}`).not.toBe('got out');
      expect(connections).toBe(2);
      expect(existsSync(made)).toBe(false);
    } finally {
      server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);
});

it("doesn't run code if Node can't block the internet", () => {
  const file = join(import.meta.dirname, 'measure.ts');
  const script = `Object.defineProperty(process, 'allowedNodeEnvironmentFlags', { value: new Set() });
    const { runMeasure } = await import(${JSON.stringify(file)});
    console.log(await runMeasure('function measure() { return 1 }', { seen: [], time: [] }, ''));`;
  const { stdout } = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script], { encoding: 'utf8' });
  expect(stdout.trim()).toBe('undefined');
});
