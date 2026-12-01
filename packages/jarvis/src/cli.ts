import { existsSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { canonicalFileRoots, configuredSources, configuredTelegram, initialConfig, loadConfig, saveConfig, type Config } from './config.ts';
import { openInputs } from './inputs.ts';
import { openIntake } from './intake.ts';
import { openCode } from './code.ts';
import { act, look } from './laptop.ts';
import { openLog } from './log.ts';
import { lookAtScreen } from './macos.ts';
import { answerAsk, live, type Mind } from './mind.ts';
import { createModels, openAI } from './providers.ts';
import { serviceStatus, startService, stopService } from './service.ts';
import { recentBeeperChatIds } from './sources.ts';
import { addBranch, addReading, changeBranch, openTree, removeBranch, showTree } from './tree.ts';
import { openTrust } from './trust.ts';
import { prepareWake } from './wake.ts';

const help = `Rufus

Your tree
  tree                           Show what you want, how things are now and Rufus's branches
  want <direction> [parent-id]   Add something you want
  change <id> <want>             Change what you want
  remove <id>                    Remove a branch and everything below it
  reading <id> <number>          Give Rufus a number he can't measure himself

Rufus
  log [count]                    Show what he's thought and done (add --all to see everything)
  limits                         Show how much AI is used (Codex only, since Claude only shows it with an answer)
  asks                           Show what he needs approval to do
  approve <id>, deny <id>        Answer him
  trust [ask|act]                Show or choose whether he asks before doing things. Looking never needs approval.

Setup
  setup                          Create or update a profile
  doctor                         Check the connections
  start [why]                    Start in the background. Rufus tells you why he started and what changed.
  stop, status                   Control the background service
  run                            Run here instead of in the background

Options
  --state <directory>            Defaults to ~/Library/Application Support/Rufus/v4
  --provider <names>             AI to use, in order: codex-cli, claude-cli, codex, claude, gemini or command:/full/path
  --codex-bin <path>             Where Codex is installed
  --claude-dir <directory>       Claude account folder for claude-cli
  --browser <yab|ardia>          Connect browser history. You can use this more than once.
  --files <directory>            Tell him when documents in this folder change. You can use this more than once.
  --telegram-settings <path|env> Connect your Telegram bot
  --beeper-chat <id>             Connect a Beeper chat. You can use this more than once.
  --beeper-recent <count>        Connect this many recent Beeper chats
  --beeper-token-file <path>     Where the Beeper token is
  --no-desktop                   Don't watch the screen
  --intake-port <port>           Let the phone send its location to this Mac
  --intake-token-file <path>     Where the phone's token is
`;

const options = {
  state: { type: 'string' }, provider: { type: 'string' }, 'codex-bin': { type: 'string' }, 'claude-dir': { type: 'string' },
  browser: { type: 'string', multiple: true }, files: { type: 'string', multiple: true }, 'telegram-settings': { type: 'string' },
  'beeper-chat': { type: 'string', multiple: true }, 'beeper-recent': { type: 'string' }, 'beeper-token-file': { type: 'string' },
  'no-desktop': { type: 'boolean' }, 'intake-port': { type: 'string' }, 'intake-token-file': { type: 'string' },
  all: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
} as const;
const parse = () => parseArgs({ allowPositionals: true, options });
type Values = ReturnType<typeof parse>['values'];

async function setup(directory: string, values: Values) {
  const existing = existsSync(join(directory, 'config.json')) ? loadConfig(directory) : initialConfig;
  if (values.browser?.some(browser => !['yab', 'ardia'].includes(browser))) throw new Error('Choose yab or ardia.');
  const telegram = values['telegram-settings'];
  const path = (value: string | undefined, before: string | undefined) => value ? resolve(value) : before;
  const config: Config = {
    version: 1,
    provider: values.provider ?? existing.provider,
    codexBin: path(values['codex-bin'], existing.codexBin),
    claudeDir: path(values['claude-dir'], existing.claudeDir),
    desktop: values['no-desktop'] ? false : existing.desktop,
    intakePort: values['intake-port'] === undefined ? existing.intakePort : Number(values['intake-port']),
    intakeTokenFile: path(values['intake-token-file'], existing.intakeTokenFile),
    browsers: values.browser ?? existing.browsers,
    files: values.files ? canonicalFileRoots(values.files) : existing.files,
    telegramSettings: telegram === 'env' ? telegram : path(telegram, existing.telegramSettings),
    beeperChats: values['beeper-chat'] ?? existing.beeperChats,
    beeperTokenFile: path(values['beeper-token-file'], existing.beeperTokenFile),
  };
  if (values['beeper-recent'] !== undefined) {
    if (values['beeper-chat']) throw new Error('Choose specific Beeper chats or recent ones, not both.');
    const token = (config.beeperTokenFile ? readFileSync(config.beeperTokenFile, 'utf8') : process.env.BEEPER_ACCESS_TOKEN)?.trim();
    if (!token) throw new Error('Supply a private Beeper token file.');
    config.beeperChats = await recentBeeperChatIds(token, Number(values['beeper-recent']), AbortSignal.timeout(7000));
    if (!config.beeperChats.length) throw new Error('Beeper returned no recent chats.');
  }
  if (config.intakePort !== undefined && (!Number.isInteger(config.intakePort) || config.intakePort < 1 || config.intakePort > 65535
    || !config.intakeTokenFile || readFileSync(config.intakeTokenFile, 'utf8').trim().length < 24)) {
    throw new Error("The phone needs a valid port and a private token file with at least 24 characters.");
  }
  // Check everything before saving.
  createModels(config.provider, config);
  configuredSources(config);
  configuredTelegram(config);
  saveConfig(directory, config);
}

async function doctor(config: Config) {
  const signal = AbortSignal.timeout(15_000);
  const check = async (name: string, test: () => Promise<string | void>) => {
    try {
      console.log(`${name}: ${await test() || 'connected'}`);
    } catch {
      process.exitCode = 1;
      console.log(`${name}: unavailable`);
    }
  };
  const telegram = configuredTelegram(config);
  await Promise.all([
    ...configuredSources(config).map(source => check(source.id.split(':')[0], async () => { await source.poll(undefined, signal); })),
    ...(config.desktop ? [check('screen', async () => { await lookAtScreen(signal); })] : []),
    check('looking around', async () => {
      if (!(await look('true', signal)).ok) throw new Error();
    }),
    ...(telegram ? [check('telegram', async () => {
      if (!(await telegram.probe(signal)).webhookActive) return;
      process.exitCode = 1;
      return 'connected, but a webhook is getting its messages';
    })] : []),
  ]);
}

async function run(directory: string, config: Config) {
  rmSync(join(directory, 'STOP'), { force: true });
  const controller = new AbortController();
  const { signal } = controller;
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const log = openLog(directory);
  const telegram = configuredTelegram(config);
  const intake = config.intakePort === undefined ? undefined
    : await openIntake(config.intakePort, config.intakeTokenFile ? readFileSync(config.intakeTokenFile, 'utf8').trim() : '');
  const trust = openTrust(directory);
  const ai = openAI(directory, createModels(config.provider, config), log, Date.now, trust.deniedResets);
  const code = openCode(directory);
  const mind: Mind = { directory, log, ai, code, look: (command, signal) => look(command, signal, { env: code.env }), act, trust, ...(telegram ? { send: (text, signal) => telegram.sendMessage(text, signal) } : {}) };
  const inputs = openInputs({
    directory, log, signal, telegram,
    look: config.desktop ? lookAtScreen : undefined,
    sources: [...configuredSources(config), ...(intake ? [{ id: 'phone', poll: intake.poll }] : [])],
    answer: (id, approved) => !!answerAsk(mind, id, approved),
    status: () => {
      const waiting = trust.asks().filter(({ status }) => status === 'waiting');
      return ['Rufus is running.', ...waiting.map(({ why, command }) => `Waiting for your answer:\n${why}\n${command}`)].join('\n\n').slice(0, 4000);
    },
  });
  mind.screen = inputs.screen;
  try {
    await live(mind, signal, message => console.log(message));
  } finally {
    stop();
    inputs.close();
    intake?.close();
  }
}

async function main() {
  const { values, positionals } = parse();
  const [command, ...args] = positionals;
  if (!command || values.help) return console.log(help);
  const directory = values.state ?? join(homedir(), 'Library', 'Application Support', 'Rufus', 'v4');
  const tree = openTree(directory);
  const trust = openTrust(directory);
  const now = () => new Date().toISOString();
  const need = (min: number, max: number, message: string) => {
    if (args.length < min || args.length > max) throw new Error(message);
  };
  /** Change the tree and log what happened. */
  const changeTree = (change: string, branch: () => string) => {
    const id = branch();
    openLog(directory).add({ kind: 'tree', branch: id, change: 'The owner: ' + change });
    return id;
  };

  switch (command) {
    case 'tree':
      console.log(showTree(tree.read()) || 'The tree is empty. Start with: want "<what you want>"');
      break;
    case 'want':
      need(1, 2, 'Say what you want. You can also add a parent ID.');
      console.log(changeTree(`added ${args[0]}`, () => tree.change(branches => addBranch(branches, args[1] ?? null, args[0], 'owner', args[0]))!.id));
      break;
    case 'change':
      need(2, 2, 'Supply a branch ID and what you want now.');
      changeTree(`changed this to ${args[1]}`, () => tree.change(branches => changeBranch(branches, args[0], args[1], args[1]))!.id);
      break;
    case 'remove': {
      need(1, 1, 'Supply a branch ID.');
      const removed = tree.change(branches => removeBranch(branches, args[0]));
      changeTree(`removed ${JSON.stringify(removed)}`, () => args[0]);
      break;
    }
    case 'reading':
      need(2, 2, 'Supply a branch ID and a number.');
      if (!args[1].trim()) throw new Error('Supply a number.');
      changeTree(`gave the number ${args[1]}`, () => tree.change(branches => addReading(branches, args[0], { at: now(), value: Number(args[1]) }))!.id);
      break;
    case 'log': {
      need(0, 1, 'Choose how many to show.');
      const count = args.length ? Number(args[0]) : 30;
      if (!Number.isInteger(count) || count < 1) throw new Error('Choose how many to show.');
      const mine = ['thought', 'ran', 'tree', 'said', 'asked', 'answered', 'problem'];
      for (const event of openLog(directory).recent.filter(({ kind }) => values.all || mine.includes(kind)).slice(-count)) console.log(JSON.stringify(event));
      break;
    }
    case 'limits': {
      const config = loadConfig(directory);
      const ai = openAI(directory, createModels(config.provider, config), openLog(directory), Date.now, trust.deniedResets);
      await ai.check(AbortSignal.timeout(20_000));
      for (const { ai: name, limits, resets, readyAt } of ai.limits()) {
        console.log(name);
        for (const { name: window, used, resetsAt } of limits) console.log(`  ${window}: ${Math.round(used)}% used, resets ${new Date(resetsAt).toLocaleString()}`);
        for (const { expiresAt } of resets) console.log(`  Reset available${expiresAt ? `, expires ${new Date(expiresAt).toLocaleString()}` : ''}`);
        if (!limits.length) console.log('  Not known yet.');
        else console.log(readyAt <= Date.now() ? '  Rufus can think for himself.' : `  Rufus will wait until ${new Date(readyAt).toLocaleString()}. Your messages don't wait.`);
      }
      break;
    }
    case 'asks':
      console.log(JSON.stringify(trust.asks().filter(({ status }) => status === 'waiting'), null, 2));
      break;
    case 'approve':
    case 'deny':
      need(1, 1, 'Supply an ID from asks.');
      if (!answerAsk({ directory, log: openLog(directory), trust }, args[0], command === 'approve')) throw new Error("There's nothing waiting with that ID.");
      break;
    case 'trust':
      need(0, 1, 'Choose ask or act.');
      if (args.length) {
        if (args[0] !== 'ask' && args[0] !== 'act') throw new Error('Choose ask or act.');
        trust.set(args[0]);
      }
      console.log(trust.level());
      break;
    case 'setup':
      need(0, 0, 'Setup only uses options.');
      await setup(directory, values);
      console.log('Rufus profile saved.');
      break;
    case 'doctor':
      await doctor(loadConfig(directory));
      break;
    case 'start':
      need(0, 1, 'Put the reason in quotes.');
      createModels(loadConfig(directory).provider);
      if (await serviceStatus(directory) !== 'stopped') throw new Error('Rufus is already running.');
      await prepareWake(directory, import.meta.dirname, args[0]);
      await startService(directory);
      console.log('Rufus is running.');
      break;
    case 'stop':
      await stopService(directory);
      console.log('Rufus stopped.');
      break;
    case 'status':
      console.log(await serviceStatus(directory));
      break;
    case 'run':
      await run(directory, loadConfig(directory));
      break;
    default:
      throw new Error(`Unknown command ${command}. Use --help.`);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
