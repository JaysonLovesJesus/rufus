#!/usr/bin/env node
/**
 * CLI for the Rufus NL-native language (.rf).
 * Usage:
 *   pnpm tsx packages/lang/src/cli.ts check <file.rf>
 *   pnpm tsx packages/lang/src/cli.ts compile <file.rf>
 *   pnpm tsx packages/lang/src/cli.ts run <file.rf> --fn <name> [--arg '<json>'] [--auto-approve]
 *   pnpm tsx packages/lang/src/cli.ts build <entry.rf> --out <dir> [--runtime <specifier>]
 *
 * Files with `import`s are checked as a whole project, and `run` builds them to ESM first.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  ClaudeLangProvider,
  HumanSuspendError,
  MemoryCheckpointStore,
  RufusRuntime,
  buildModule,
  buildProject,
  checkProject,
  compile,
  formatDiagnostic,
  parse,
  setRuntime,
  type Diagnostic,
} from './index';

const args = process.argv.slice(2);
const [cmd, file] = args;
const USAGE = [
  'Usage: rf <check|compile|run> <file.rf> [--fn <name>] [--arg <json>] [--auto-approve]',
  '       rf build <entry.rf> --out <dir> [--runtime <specifier>]',
].join('\n');
if (!cmd || !file) {
  console.error(USAGE);
  process.exit(1);
}

const flag = (name: string) => {
  const idx = args.indexOf(name);
  return idx >= 0 ? args[idx + 1] : undefined;
};

function report(diagnostics: Diagnostic[]): void {
  for (const d of diagnostics) console.error(formatDiagnostic(d) + '\n');
  if (diagnostics.some((d) => d.severity === 'error')) process.exit(1);
}

if (cmd === 'build') {
  const outDir = flag('--out');
  if (!outDir) {
    console.error(USAGE);
    process.exit(1);
  }
  const result = buildProject({ entry: file, outDir, runtimeImportPath: flag('--runtime') });
  report(result.diagnostics);
  for (const f of result.files) {
    console.log(`${path.relative(process.cwd(), f.source)} -> ${path.relative(process.cwd(), f.output)}`);
  }
  console.log(`ok: built ${result.files.length} module(s) into ${outDir}`);
  process.exit(0);
}

const source = fs.readFileSync(file, 'utf8');
const parsed = parse(source, file);
const hasImports = parsed.program.decls.some((d) => d.kind === 'ImportDecl');
const project = hasImports && cmd !== 'compile' ? checkProject(file) : undefined;
const compiled = compile(parsed.program);
report(project?.diagnostics ?? [...parsed.diagnostics, ...compiled.diagnostics]);

if (cmd === 'check') {
  const extra = project ? `, ${project.modules.length} modules` : '';
  console.log(`ok: ${file} (${parsed.program.decls.length} declarations${extra}, 0 errors)`);
} else if (cmd === 'compile') {
  console.log(compiled.code);
} else if (cmd === 'run') {
  const fnName = flag('--fn') ?? 'main';
  const rawArg = flag('--arg');
  const autoApprove = args.includes('--auto-approve');
  const inputArg = rawArg !== undefined ? JSON.parse(rawArg) : undefined;

  const structs: Record<string, Array<{ name: string; type: string; optional?: boolean }>> = {};
  const programs = project?.modules.map((m) => m.program) ?? [parsed.program];
  for (const d of programs.flatMap((p) => p.decls)) {
    if (d.kind === 'StructDecl') {
      structs[d.name] = d.fields.map((f) => ({ name: f.name, type: f.type.name, optional: f.type.optional }));
    }
  }
  const provider = new ClaudeLangProvider({ structs });
  const checkpoints = new MemoryCheckpointStore();
  type Exports = Record<string, (...a: unknown[]) => Promise<unknown>>;

  const demoEnv = {
    calendar: {
      find: (code: string) => ({ id: 'evt_demo', code, depart: '2026-12-28 18:00' }),
      update: (_existing: unknown, flight: unknown) => ({ ok: true, value: { updated: flight } }),
    },
    telegram: { send: (msg: string) => console.log(`[telegram.send] ${msg}`) },
    gmail: { archive: (id: string) => console.log(`[gmail.archive] ${id}`) },
  };

  // Built next to the entry so npm imports resolve from the project's node_modules.
  const buildDir = hasImports
    ? fs.mkdtempSync(path.join(path.dirname(path.resolve(file)), '.rf-run-'))
    : undefined;

  try {
    let load: (rt: RufusRuntime) => Exports;
    if (buildDir) {
      const result = buildProject({ entry: file, outDir: buildDir });
      report(result.diagnostics);
      const mod = (await import(pathToFileURL(result.files[0].output).href)) as Exports;
      load = (rt) => {
        setRuntime(rt, demoEnv);
        return mod;
      };
    } else {
      const built = buildModule<Exports>(source, file);
      load = (rt) => built.instantiate(rt, demoEnv);
    }
    const runId = `cli_${Date.now()}`;
    let rt = new RufusRuntime({ runId, provider, checkpoints, budget: { maxCostUsd: 0.5, maxTurns: 10 } });
    const runOnce = async () => {
      const fn = load(rt)[fnName];
      if (typeof fn !== 'function') {
        const hint = buildDir ? ' (files with imports only expose `export fn`)' : '';
        throw new Error(`Function "${fnName}" not found in ${file}${hint}`);
      }
      return inputArg !== undefined ? await fn(inputArg) : await fn();
    };

    let result: unknown;
    while (true) {
      try {
        result = await runOnce();
        break;
      } catch (err) {
        if (err instanceof HumanSuspendError) {
          console.log(`[ask human] ${err.question}`);
          if (!autoApprove) {
            console.log(`Suspended at step ${err.stepId}. Re-run with --auto-approve to simulate yes.`);
            break;
          }
          console.log('[ask human] -> auto-approved (true), resuming from checkpoint...');
          await rt.provideHumanAnswer(runId, err.stepId, true);
          rt = new RufusRuntime({ runId, provider, checkpoints, budget: { maxCostUsd: 0.5, maxTurns: 10 } });
          continue;
        }
        throw err;
      }
    }
    if (result !== undefined) console.log('[result]', result);
    console.log('[stats]', JSON.stringify(rt.stats()));
  } finally {
    await provider.close();
    if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
  }
} else {
  console.error(`Unknown command: ${cmd}`);
  process.exit(1);
}
