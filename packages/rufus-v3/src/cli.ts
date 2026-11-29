#!/usr/bin/env -S npx tsx
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ClaudeLangProvider,
  type ModelProvider,
  type StructFieldSchema,
} from '../../lang/src/index';
import { RufusV3Engine, type RunOutcome } from './engine';
import { RufusV3Daemon } from './daemon';
import { startV3Dashboard } from './dashboard';
import { ActiveAppSense, ReposSense, SenseManager, TelegramSense } from './senses';
import { createDefaultToolRegistry } from './tools';
import { RufusV3Store, type V3Event } from './store';

const RUFUS_V3_STRUCTS: Record<string, StructFieldSchema[]> = {
  Plan: [
    { name: 'summary', type: 'str' },
    { name: 'action', type: 'str' },
    { name: 'target', type: 'str' },
    { name: 'detail', type: 'str' },
  ],
  GoalDraft: [
    { name: 'title', type: 'str' },
    { name: 'target', type: 'str' },
  ],
};

function defaultWorkspace(): string {
  return process.env.RUFUS_V3_DIR || path.join(os.homedir(), '.rufus-v3');
}

interface ParsedArgs {
  positionals: string[];
  workspaceDir: string;
  autoApprove: boolean;
  source?: string;
  text?: string;
  subject?: string;
  from?: string;
  add: boolean;
  help: boolean;
}

function parseArgs(args: string[]): ParsedArgs {
  const positionals: string[] = [];
  let workspaceDir = defaultWorkspace();
  let autoApprove = false;
  let source: string | undefined;
  let text: string | undefined;
  let subject: string | undefined;
  let from: string | undefined;
  let add = false;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--workspace' || arg === '-w') {
      const next = args[++i];
      if (!next) throw new Error('Missing value for --workspace');
      workspaceDir = path.resolve(next);
    } else if (arg === '--auto-approve') {
      autoApprove = true;
    } else if (arg === '--source') {
      const next = args[++i];
      if (!next) throw new Error('Missing value for --source');
      source = next;
    } else if (arg === '--text') {
      const next = args[++i];
      if (!next) throw new Error('Missing value for --text');
      text = next;
    } else if (arg === '--subject') {
      const next = args[++i];
      if (!next) throw new Error('Missing value for --subject');
      subject = next;
    } else if (arg === '--from') {
      const next = args[++i];
      if (!next) throw new Error('Missing value for --from');
      from = next;
    } else if (arg === '--add') {
      add = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, workspaceDir, autoApprove, source, text, subject, from, add, help };
}

function parseHumanAnswer(raw: string): boolean | string {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'yes' || normalized === 'y' || normalized === 'true') return true;
  if (normalized === 'no' || normalized === 'n' || normalized === 'false') return false;
  return raw;
}

function printOutcome(outcome: RunOutcome): void {
  if (outcome.status === 'suspended') {
    console.log(`\n[Rufus needs approval]`);
    console.log(`Run ID:   ${outcome.runId}`);
    console.log(`Question: ${outcome.question}`);
    console.log(`Resume:   rufus-v3 answer ${outcome.runId} yes|no\n`);
    return;
  }

  const cost = outcome.stats.totalCostUsd.toFixed(4);
  console.log(
    `Completed run ${outcome.runId} (turns=${outcome.stats.turns}, cost=$${cost}, executed=${outcome.executedPlans.length}, archived=${outcome.archivedIds.length}).`,
  );
}

function printHelp(): void {
  console.log(
    [
      'Rufus v3 CLI (.rf runtime)',
      '',
      'Usage:',
      '  rufus-v3 wake "<message>" [--workspace <dir>] [--auto-approve]',
      '  rufus-v3 event --source <src> --text "<text>" [--subject <subj>] [--from <from>] [--workspace <dir>] [--auto-approve]',
      '  rufus-v3 pending [--workspace <dir>]',
      '  rufus-v3 answer <runId> <yes|no|text> [--workspace <dir>]',
      '  rufus-v3 goals [--workspace <dir>] [--add "<title>" "<target>"]',
      '  rufus-v3 replay <runId> [--workspace <dir>]',
      '',
      `Default workspace: ${defaultWorkspace()}`,
    ].join('\n'),
  );
}

function makeReplayOnlyProvider(): ModelProvider {
  return {
    async ask() {
      throw new Error('Replay should not invoke live model ask()');
    },
    async verify() {
      throw new Error('Replay should not invoke live model verify()');
    },
  };
}

async function runWithOptionalAutoApprove(
  engine: RufusV3Engine,
  event: V3Event,
  autoApprove: boolean,
): Promise<RunOutcome> {
  let outcome = await engine.ingest(event);
  let approvals = 0;
  while (autoApprove && outcome.status === 'suspended' && approvals < 5) {
    console.log(`[auto-approve] Approving: ${outcome.question}`);
    outcome = await engine.answerHuman(outcome.runId, true);
    approvals++;
  }
  return outcome;
}

export async function main(argv: string[]): Promise<void> {
  const [cmd = 'help', ...rest] = argv;
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  const parsed = parseArgs(rest);
  if (parsed.help) {
    printHelp();
    return;
  }

  if (cmd === 'pending') {
    const store = new RufusV3Store(parsed.workspaceDir);
    const items = store.listPending();
    if (items.length === 0) {
      console.log('No pending human approvals.');
      return;
    }
    for (const item of items) {
      console.log(`- ${item.runId} [${item.createdAt}] (${item.event.source})`);
      console.log(`  Q: ${item.question}`);
    }
    return;
  }

  if (cmd === 'goals') {
    const store = new RufusV3Store(parsed.workspaceDir);
    if (parsed.add) {
      const [title, target] = parsed.positionals;
      if (!title || !target) {
        throw new Error('Usage: rufus-v3 goals --add "<title>" "<target>" [--workspace <dir>]');
      }
      const goal = store.addGoal({ title, target });
      console.log(`Added goal ${goal.id}: ${goal.title} (target: ${goal.target})`);
      return;
    }
    const goals = store.listGoals();
    if (goals.length === 0) {
      console.log('No goals recorded.');
      return;
    }
    for (const g of goals) {
      console.log(`- ${g.id} [${g.status}] ${g.title} — target: ${g.target}`);
    }
    return;
  }

  if (cmd === 'replay') {
    const [runId] = parsed.positionals;
    if (!runId) {
      throw new Error('Usage: rufus-v3 replay <runId> [--workspace <dir>]');
    }
    const engine = new RufusV3Engine({
      workspaceDir: parsed.workspaceDir,
      provider: makeReplayOnlyProvider(),
    });
    const started = performance.now();
    const outcome = await engine.replay(runId);
    const elapsedMs = performance.now() - started;
    console.log(
      `Replayed ${runId} in ${elapsedMs.toFixed(2)}ms (status=${outcome.status}, cost=$${outcome.stats.totalCostUsd.toFixed(4)}).`,
    );
    if (outcome.status === 'completed') {
      for (const msg of outcome.sentMessages) {
        console.log(`\n[Replayed Message]\n${msg}`);
      }
      if (outcome.executedPlans.length > 0) {
        console.log(`Executed plans: ${outcome.executedPlans.map((p) => p.summary).join('; ')}`);
      }
      if (outcome.archivedIds.length > 0) {
        console.log(`Archived IDs: ${outcome.archivedIds.join(', ')}`);
      }
    } else {
      console.log(`Suspended at: ${outcome.question}`);
    }
    return;
  }

  if (cmd === 'wake' || cmd === 'event' || cmd === 'answer') {
    const provider = new ClaudeLangProvider({ structs: RUFUS_V3_STRUCTS });
    const engine = new RufusV3Engine({
      workspaceDir: parsed.workspaceDir,
      provider,
      onSend: (msg) => {
        console.log(`\n[Rufus]\n${msg}\n`);
      },
    });

    try {
      if (cmd === 'wake') {
        const message = parsed.positionals.join(' ').trim();
        if (!message) {
          throw new Error('Usage: rufus-v3 wake "<message>" [--workspace <dir>] [--auto-approve]');
        }
        const event: V3Event = {
          id: `evt_${randomUUID().slice(0, 8)}`,
          source: 'owner:cli',
          from: 'owner',
          body: message,
          at: new Date().toISOString(),
        };
        const outcome = await runWithOptionalAutoApprove(engine, event, parsed.autoApprove);
        printOutcome(outcome);
        return;
      }

      if (cmd === 'event') {
        if (!parsed.source || !parsed.text) {
          throw new Error(
            'Usage: rufus-v3 event --source <src> --text "<text>" [--workspace <dir>] [--auto-approve]',
          );
        }
        const event: V3Event = {
          id: `evt_${randomUUID().slice(0, 8)}`,
          source: parsed.source,
          ...(parsed.from ? { from: parsed.from } : {}),
          ...(parsed.subject ? { subject: parsed.subject } : {}),
          body: parsed.text,
          at: new Date().toISOString(),
        };
        const outcome = await runWithOptionalAutoApprove(engine, event, parsed.autoApprove);
        printOutcome(outcome);
        return;
      }

      // cmd === 'answer'
      const [runId, ...answerParts] = parsed.positionals;
      const rawAnswer = answerParts.join(' ').trim();
      if (!runId || !rawAnswer) {
        throw new Error('Usage: rufus-v3 answer <runId> <yes|no|text> [--workspace <dir>]');
      }
      const outcome = await engine.answerHuman(runId, parseHumanAnswer(rawAnswer));
      printOutcome(outcome);
      return;
    } finally {
      await provider.close();
    }
  }

  if (cmd === 'dashboard') {
    const provider = new ClaudeLangProvider({ structs: RUFUS_V3_STRUCTS });
    const tools = createDefaultToolRegistry({ workspaceDir: parsed.workspaceDir });
    const engine = new RufusV3Engine({
      workspaceDir: parsed.workspaceDir,
      provider,
      onExecute: (plan) => tools.executePlan(plan),
      onSend: (msg) => console.log(`[Rufus] ${msg}`),
    });
    const dash = await startV3Dashboard({
      workspaceDir: parsed.workspaceDir,
      onAnswer: (runId, answer) => engine.answerHuman(runId, answer),
    });
    console.log(`Rufus v3 dashboard: ${dash.url}  (workspace ${parsed.workspaceDir}). Ctrl+C to stop.`);
    const stop = async () => {
      await dash.close();
      await provider.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void stop());
    process.on('SIGTERM', () => void stop());
    await new Promise(() => {});
  }

  if (cmd === 'start') {
    const provider = new ClaudeLangProvider({ structs: RUFUS_V3_STRUCTS });
    const tools = createDefaultToolRegistry({ workspaceDir: parsed.workspaceDir });
    const senses = new SenseManager({ stateDir: parsed.workspaceDir });
    if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) {
      senses.register(
        new TelegramSense({
          token: process.env.TELEGRAM_BOT_TOKEN,
          ownerChatId: process.env.TELEGRAM_CHAT_ID,
          stateDir: parsed.workspaceDir,
        }),
      );
    }
    senses.register(new ReposSense({ repos: [process.cwd()] }));
    senses.register(new ActiveAppSense());

    const daemon = new RufusV3Daemon({
      workspaceDir: parsed.workspaceDir,
      provider,
      senses: [senses],
      onExecute: (plan) => tools.executePlan(plan),
      onSend: (msg) => console.log(`[Rufus] ${msg}`),
    });
    await daemon.start();
    const dash = await startV3Dashboard({
      workspaceDir: parsed.workspaceDir,
      onAnswer: (runId, answer) => daemon.engine.answerHuman(runId, answer),
    });
    console.log(`Rufus v3 daemon: http://127.0.0.1:${daemon.port}/health`);
    console.log(`Rufus v3 dashboard: ${dash.url}`);
    const stop = async () => {
      await dash.close();
      await daemon.stop();
      await provider.close();
      process.exit(0);
    };
    process.on('SIGINT', () => void stop());
    process.on('SIGTERM', () => void stop());
    await new Promise(() => {});
  }

  throw new Error(`Unknown command: ${cmd}. Run with --help for usage.`);
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
