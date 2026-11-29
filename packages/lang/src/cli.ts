#!/usr/bin/env node
/**
 * CLI for the Rufus NL-native language (.rf).
 * Usage:
 *   pnpm tsx packages/lang/src/cli.ts check <file.rf>
 *   pnpm tsx packages/lang/src/cli.ts compile <file.rf>
 *   pnpm tsx packages/lang/src/cli.ts run <file.rf> --fn <name> [--arg '<json>'] [--auto-approve]
 */
import fs from 'node:fs';
import {
  ClaudeLangProvider,
  HumanSuspendError,
  MemoryCheckpointStore,
  RufusRuntime,
  buildModule,
  compile,
  formatDiagnostic,
  parse,
} from './index';

const args = process.argv.slice(2);
const [cmd, file] = args;
if (!cmd || !file) {
  console.error('Usage: rf <check|compile|run> <file.rf> [--fn <name>] [--arg <json>] [--auto-approve]');
  process.exit(1);
}

const source = fs.readFileSync(file, 'utf8');
const parsed = parse(source, file);
const compiled = compile(parsed.program);
const diagnostics = [...parsed.diagnostics, ...compiled.diagnostics];

if (diagnostics.length > 0) {
  for (const d of diagnostics) console.error(formatDiagnostic(d) + '\n');
  if (diagnostics.some((d) => d.severity === 'error')) process.exit(1);
}

if (cmd === 'check') {
  console.log(`ok: ${file} (${parsed.program.decls.length} declarations, 0 errors)`);
} else if (cmd === 'compile') {
  console.log(compiled.code);
} else if (cmd === 'run') {
  const flag = (name: string) => {
    const idx = args.indexOf(name);
    return idx >= 0 ? args[idx + 1] : undefined;
  };
  const fnName = flag('--fn') ?? 'main';
  const rawArg = flag('--arg');
  const autoApprove = args.includes('--auto-approve');
  const inputArg = rawArg !== undefined ? JSON.parse(rawArg) : undefined;

  const structs: Record<string, Array<{ name: string; type: string; optional?: boolean }>> = {};
  for (const d of parsed.program.decls) {
    if (d.kind === 'StructDecl') {
      structs[d.name] = d.fields.map((f) => ({ name: f.name, type: f.type.name, optional: f.type.optional }));
    }
  }
  const provider = new ClaudeLangProvider({ structs });
  const checkpoints = new MemoryCheckpointStore();
  const built = buildModule<Record<string, (...a: unknown[]) => Promise<unknown>>>(source, file);

  const demoEnv = {
    calendar: {
      find: (code: string) => ({ id: 'evt_demo', code, depart: '2026-12-28 18:00' }),
      update: (_existing: unknown, flight: unknown) => ({ ok: true, value: { updated: flight } }),
    },
    telegram: { send: (msg: string) => console.log(`[telegram.send] ${msg}`) },
    gmail: { archive: (id: string) => console.log(`[gmail.archive] ${id}`) },
  };

  try {
    const runId = `cli_${Date.now()}`;
    let rt = new RufusRuntime({ runId, provider, checkpoints, budget: { maxCostUsd: 0.5, maxTurns: 10 } });
    const runOnce = async () => {
      const mod = built.instantiate(rt, demoEnv);
      const fn = mod[fnName];
      if (typeof fn !== 'function') throw new Error(`Function "${fnName}" not found in ${file}`);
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
  }
} else {
  console.error(`Unknown command: ${cmd}`);
  process.exit(1);
}
