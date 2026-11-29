import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HumanSuspendError,
  MemoryCheckpointStore,
  RufusRuntime,
  buildModule,
  buildProject,
  compileFileToEsm,
  formatDiagnostic,
  parse,
  runWithRuntime,
  setRuntime,
  type ModelAskRequest,
  type ModelProvider,
  type ModelVerifyRequest,
} from '../packages/lang/src/index';

const tempDirs: string[] = [];

afterEach(() => {
  setRuntime(undefined);
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Write a throwaway `.rf` project and return its root. */
function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-modules-'));
  tempDirs.push(root);
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
  }
  return root;
}

function build(files: Record<string, string>, entry = 'main.rf') {
  const root = project(files);
  const outDir = path.join(root, 'out');
  const result = buildProject({ entry: path.join(root, entry), outDir });
  return { root, outDir, ...result };
}

async function load(files: Record<string, string>): Promise<Record<string, any>> {
  const result = build(files);
  expect(result.diagnostics.map(formatDiagnostic)).toEqual([]);
  return import(pathToFileURL(result.files[0].output).href);
}

function provider(handlers: {
  ask?: (req: ModelAskRequest) => unknown;
  verify?: (req: ModelVerifyRequest) => boolean;
} = {}): ModelProvider & { asks: ModelAskRequest[]; verifies: ModelVerifyRequest[] } {
  const asks: ModelAskRequest[] = [];
  const verifies: ModelVerifyRequest[] = [];
  return {
    asks,
    verifies,
    async ask(req) {
      asks.push(req);
      return { output: handlers.ask?.(req) ?? 'ok', costUsd: 0.01 };
    },
    async verify(req) {
      verifies.push(req);
      return { passed: handlers.verify?.(req) ?? true, costUsd: 0.001 };
    },
  };
}

const HELPER_RF = `
import fs from "node:fs";
import * as path from "node:path";

export spec Greeting = a friendly greeting that addresses someone by name
  where self.len() <= 80;

export fn save_note(dir: str, name: str, text: str) -> str {
  let file = path.join(dir, name);
  fs.writeFileSync(file, text, "utf8");
  return file;
}
`;

const MAIN_RF = `
import { save_note, Greeting } from "./helper.rf";
import { readFileSync as read, existsSync } from "node:fs";

export fn run(dir: str, who: str) {
  let greeting: Greeting = ask fast "greet {who}";
  let file = save_note(dir, "greeting.txt", greeting);
  let text = read(file, "utf8");
  return { file: file, text: text, friendly: text is Greeting, exists: existsSync(file) };
}
`;

describe('.rf multi-file ESM projects', () => {
  it('builds a 2-file project and runs the emitted .mjs end-to-end', async () => {
    const { root, outDir, files, diagnostics } = build({ 'main.rf': MAIN_RF, 'helper.rf': HELPER_RF });
    expect(diagnostics).toEqual([]);
    expect(files.map((f) => path.relative(outDir, f.output))).toEqual(['main.mjs', 'helper.mjs']);

    const code = fs.readFileSync(files[0].output, 'utf8');
    expect(code).toContain('import { save_note, Greeting } from "./helper.mjs";');
    expect(code).toContain('import { readFileSync as read, existsSync } from "node:fs";');
    expect(code).toContain('export async function run(dir, who) {');

    const mod = await import(pathToFileURL(files[0].output).href);
    await expect(mod.run(root, 'Ada')).rejects.toThrow('No active Rufus runtime');

    const model = provider({ ask: () => 'Hello Ada, lovely to see you!' });
    setRuntime(new RufusRuntime({ provider: model, enableJit: false }));
    const result = await mod.run(root, 'Ada');

    expect(result).toEqual({
      file: path.join(root, 'greeting.txt'),
      text: 'Hello Ada, lovely to see you!',
      friendly: true,
      exists: true,
    });
    expect(fs.readFileSync(result.file, 'utf8')).toBe(result.text);
    expect(model.asks.map((a) => [a.prompt, a.expectedType])).toEqual([['greet Ada', 'Greeting']]);
    expect(model.verifies.map((v) => v.specName)).toEqual(['Greeting', 'Greeting']);

    // The same output also runs under plain Node, outside the test runner.
    const script = path.join(root, 'run.mjs');
    fs.writeFileSync(
      script,
      `import { run } from "./out/main.mjs";
       import { RufusRuntime, setRuntime } from ${JSON.stringify(pathToFileURL(path.resolve('packages/lang/src/runtime.ts')).href)};
       setRuntime(new RufusRuntime({ provider: {
         ask: async () => ({ output: "Hi Bo!" }),
         verify: async () => ({ passed: true }),
       } }));
       process.stdout.write((await run(${JSON.stringify(root)}, "Bo")).text);`,
    );
    const stdout = execFileSync(process.execPath, [script], { encoding: 'utf8', stdio: 'pipe' });
    expect(stdout).toBe('Hi Bo!');
  });

  it('supports while, arrows, try/catch/throw, ternaries, ??, compound assignment, new and templates', async () => {
    const mod = await load({
      'main.rf': `
        import { setTimeout as sleep } from "node:timers/promises";

        export const LIMIT = 5;
        export let double = x => x * 2;
        const label = (name, n: int) => \`\${name}: \${n > 1 ? "many" : "one"} \\\`q\\\` \\\${raw}\`;

        export fn count() {
          let mut total = 0;
          let mut i = 0;
          while true {
            i++;
            if i % 2 == 0 { continue; }
            if i > LIMIT { break; }
            total += i;
          }
          total -= 1;
          total *= 3;
          let box = { seen: [0] };
          box.seen[0] = total;
          box.seen[0]++;
          return box.seen[0];
        }

        export fn shapes(items, fallback) {
          let big = items.map(double).filter((n) => n > 2).sort((a, b) => b - a);
          let sum = big.reduce((acc, n) => {
            let next = acc + n;
            return next;
          }, 0);
          let seen = new Map();
          seen.set("sum", sum);
          await new Promise((resolve) => setTimeout(resolve, 1));
          await sleep(1);
          return [big, seen.get("sum"), seen.get("nope") ?? fallback, label("x", sum), { n: -3 }.n];
        }

        export fn delayed(items) {
          return Promise.all(items.map((n) => {
            await sleep(1);
            return double(n) + count();
          }));
        }

        fn explode(msg) { throw new Error(msg); }

        export fn rescue(msg) {
          try {
            explode(msg);
          } catch (err) {
            return err.message;
          }
          return "unreachable";
        }

        export fn unwrap_or_pick(find, flag) {
          let value = find()?;
          let picked = flag ? value : -value;
          return picked;
        }
      `,
    });

    expect(mod.LIMIT).toBe(5);
    expect(mod.double(4)).toBe(8);
    // 1 + 3 + 5 = 9, then (9 - 1) * 3 + 1
    expect(await mod.count()).toBe(25);
    expect(await mod.shapes([1, 2, 3], 'none')).toEqual([
      [6, 4],
      10,
      'none',
      'x: many `q` ${raw}',
      -3,
    ]);
    expect(await mod.delayed([1, 2])).toEqual([27, 29]);
    expect(await mod.rescue('boom')).toBe('boom');
    expect(await mod.unwrap_or_pick(() => 7, false)).toBe(-7);
    // A `fn` without a return type bails out of `?` with no value.
    expect(await mod.unwrap_or_pick(() => null, true)).toBeUndefined();
  });

  it('keeps specs, structs, host tools and durable suspension working across modules', async () => {
    const { root, files, diagnostics } = build(
      {
        'brains/sort.rf': `
          export struct Plan { summary: str }
          export spec Noise = marketing newsletter;
          export fn lane(event) {
            if event is Noise { return "noise"; }
            return "other";
          }
        `,
        'app/main.rf': `
          import { Plan as Move, Noise as Junk, lane } from "../brains/sort.rf";
          import * as brain from "../brains/sort.rf";

          spec Noise = a loud sound;
          tool write owner.send(msg: str) -> Receipt;

          export fn triage(event) {
            let plan: Move = ask fast "plan {event}";
            let mut kind = "keep";
            match event {
              Junk => kind = "junk",
              _ => kind = "keep"
            }
            return [plan.summary, kind, event is brain.Noise, event is Noise, lane(event), brain.lane(event)];
          }

          export fn confirm(msg) {
            try {
              if ask human "Send {msg}?" { owner.send(msg); }
            } catch (err) {
              return "swallowed";
            }
            return "done";
          }
        `,
      },
      'app/main.rf',
    );
    expect(diagnostics).toEqual([]);
    const mod = await import(pathToFileURL(files[0].output).href);
    expect(files.map((f) => path.relative(path.join(root, 'out'), f.output))).toEqual([
      path.join('app', 'main.mjs'),
      path.join('brains', 'sort.mjs'),
    ]);

    const sent: string[] = [];
    const checkpoints = new MemoryCheckpointStore();
    const model = provider({
      ask: () => '```json\n{"summary":"file it","extra":1}\n```',
      verify: (req) => req.meaning === 'marketing newsletter',
    });
    const env = { owner: { send: (msg: string) => sent.push(msg) } };
    const runtime = () => new RufusRuntime({ runId: 'r1', provider: model, checkpoints, enableJit: false });

    const triaged = await runWithRuntime(runtime(), () => mod.triage('50% off'), env);
    expect(triaged).toEqual(['file it', 'junk', true, false, 'noise', 'noise']);
    // Same-named specs with different meanings stay distinct in the runtime registry.
    expect(new Set(model.verifies.map((v) => `${v.specName}: ${v.meaning}`))).toEqual(
      new Set(['Noise: a loud sound', 'Noise@../brains/sort.rf: marketing newsletter']),
    );

    const suspended = await runWithRuntime(runtime(), () => mod.confirm('hi'), env).catch((e: unknown) => e);
    expect(suspended).toBeInstanceOf(HumanSuspendError);
    const { stepId } = suspended as HumanSuspendError;
    expect(stepId).toMatch(/^main\.rf#confirm:\d+:\d+$/);

    await runtime().provideHumanAnswer('r1', stepId, true);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await runWithRuntime(runtime(), () => mod.confirm('hi'), env)).toBe('done');
    }
    expect(sent).toEqual(['hi']);
  });

  it('reports bad imports and module mistakes instead of emitting broken output', () => {
    const { outDir, files, diagnostics } = build({
      'main.rf': `
        import helper from "./helper.rf";
        import { hidden, missing } from "./helper.rf";
        import { gone } from "./gone.rf";
        import * as ns from "./helper.rf";

        const early = ask fast "too soon";
        fn hidden() { break; }
        fn run(x) { return x is ns.shown; }
      `,
      'helper.rf': `
        fn hidden() {}
        export fn shown() {}
      `,
    });
    expect(files).toEqual([]);
    expect(fs.existsSync(outDir)).toBe(false);
    expect(diagnostics.map((d) => d.code).sort()).toEqual(
      ['E002', 'E006', 'E008', 'E008', 'E008', 'E009', 'E010', 'E011'],
    );
  });

  it('never overwrites a hand-written .mjs file', () => {
    const root = project({ 'main.rf': 'export fn one() { return 1; }', 'main.mjs': 'export const mine = 1;' });
    const result = buildProject({ entry: path.join(root, 'main.rf'), outDir: root });
    expect(result.diagnostics.map((d) => d.code)).toEqual(['E012']);
    expect(fs.readFileSync(path.join(root, 'main.mjs'), 'utf8')).toBe('export const mine = 1;');
  });

  it('builds from the CLI', () => {
    const root = project({ 'main.rf': MAIN_RF, 'helper.rf': HELPER_RF });
    const stdout = execFileSync(
      process.execPath,
      ['--import', 'tsx', 'packages/lang/src/cli.ts', 'build', path.join(root, 'main.rf'), '--out', path.join(root, 'dist')],
      { encoding: 'utf8', stdio: 'pipe' },
    );
    expect(stdout).toContain('built 2 module(s)');
    expect(fs.existsSync(path.join(root, 'dist', 'helper.mjs'))).toBe(true);
  });

  it('compiles a single file leniently and keeps the in-process target working with imports', async () => {
    const source = `
      import path from "node:path";
      import { Urgent } from "./not-written-yet.rf";
      export const ext = path.extname("a.rf");
      export fn check_it(text) { return text is Urgent; }
    `;
    const esm = compileFileToEsm(source, 'virtual.rf', './runtime.js');
    expect(esm.diagnostics).toEqual([]);
    expect(esm.code).toContain('from "./runtime.js";');
    expect(esm.code).toContain('from "./not-written-yet.mjs";');

    const built = buildModule<{ ext: string; check_it: (t: string) => Promise<boolean> }>(source);
    const rt = new RufusRuntime({ provider: provider() });
    rt.registerSpec({ name: 'Urgent', meaning: 'urgent' });
    const mod = built.instantiate(rt, {
      imports: { 'node:path': path, './not-written-yet.rf': { Urgent: { name: 'Urgent' } } },
    });
    expect(mod.ext).toBe('.rf');
    expect(await mod.check_it('now')).toBe(true);
  });

  it('terminates on stray tokens inside a block', () => {
    for (const src of ['fn f() { ] }', 'fn f() { a ] b; }', 'fn f() { ) = 1; }', 'fn f() { : }']) {
      expect(parse(src).diagnostics.length).toBeGreaterThan(0);
    }
  });

  it('tells `?` unwrapping apart from the ternary operator', () => {
    const kinds = (expr: string) => {
      const { program, diagnostics } = parse(`fn f(a, b, c) { let v = ${expr}; }`);
      expect(diagnostics).toEqual([]);
      return JSON.stringify(program.decls[0], (key, v) => (key === 'span' ? undefined : v)).match(
        /TryUnwrapExpr|ConditionalExpr/g,
      );
    };
    expect(kinds('a()?')).toEqual(['TryUnwrapExpr']);
    expect(kinds('a()? - 1')).toEqual(['TryUnwrapExpr']);
    expect(kinds('a ? b : c')).toEqual(['ConditionalExpr']);
    expect(kinds('a ? -1 : [c]')).toEqual(['ConditionalExpr']);
    expect(kinds('a()?[0]')).toEqual(['TryUnwrapExpr']);
    expect(kinds('a()? ? b : c')).toEqual(['ConditionalExpr', 'TryUnwrapExpr']);
  });
});
