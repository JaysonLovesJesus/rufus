import { nightlyTick } from './nightly.ts';
import { investigateNext, queueInvestigation } from './task-worker.ts';
import { readBugProposal } from './tasks.ts';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { readGuess, type Guess } from './mind.ts';
import { addBranch, addReading, changeBranch, openTree, removeBranch, showTree } from './tree.ts';
import { growTree, measureTree } from './grow.ts';
import { openState } from './state.ts';
import { captureMac, lookForTime, observeMac, parseObservation } from './macos.ts';
import { trackTime } from './time.ts';
import { createModel } from './providers.ts';
import { watch } from './watch.ts';
import { openIntake } from './intake.ts';
import { setTrust } from './trust.ts';
import { correct, dispatchDecision, thinkOnce } from './loop.ts';
import { initialConfig, loadConfig, saveConfig, canonicalFileRoots, configuredSources, configuredTelegram, type Config } from './config.ts';
import { startService, stopService, serviceStatus } from './service.ts';
import { recentBeeperChatIds } from './sources.ts';
import { connectedObserver } from './connect.ts';
import { handsDigest, performAction, readCapability } from './hands.ts';

const help = `Rufus V4

  setup                          Create or update a clean owner profile
  doctor                         Check configured connections
  run                            Run the configured mind continuously
  start                          Start Rufus at login and now
  status                         Show whether the macOS login service is running
  stop                           Stop Rufus and disable login startup
  replay <observation.json>       Make one offline guess and save it
  watch                          Observe the Mac and suggest what Rufus would do
  history                        Show saved decisions and corrections
  correct <decision-id> <text>    Record a correction
  teach <id> <doing> <matters> <jarvis>
  investigate <project> <report> <file...>
  learn-now                      Verify and publish today’s learned rules
  jobs                           Review background investigations
  proposal <id>                  Read a prepared fix
  actions                        Review decisions with proposed actions
  approve <id>                   Approve a pending action
  dismiss <id>                   Dismiss a pending action
  tree                           Show what you want, how things are now and Rufus's branches
  want <direction> [parent-id]   Add something you want
  change <id> <want>             Change what you want
  remove <id>                    Remove a branch and everything below it
  reading <id> <number>          Give Rufus a number he can't measure himself
  grow [times]                   Work on the tree now, up to 10 times
  trust <capability> <suggest|ask|act>
  act <capability> <argument>    Dispatch an owner-selected desktop action

Capabilities
  yab.open, ardia.open, mac.activate, mac.notify

Options
  --approve                      Approve an action with ask trust
  --state <directory>            Defaults to ~/Library/Application Support/Rufus/v4
  --provider <names>             AI to use, in order: codex-cli, claude-cli, codex, claude, gemini or command:/full/path
                                 Example: codex-cli,claude-cli
  --claude-dir <directory>       Claude account folder for claude-cli
  --codex-bin <path>              Existing Codex executable for subscription login
  --browser <yab|ardia>          Connect browser history, repeatable
  --files <directory>            Connect a file directory, repeatable
  --file-names                   Include basenames for selected file roots
  --file-contents                Include bounded excerpts from selected text files
  --browser-details              Include history titles and paths
  --telegram-settings <path|env> Connect the owner's bot
  --beeper-chat <id>             Connect a Beeper chat, repeatable
  --beeper-recent <count>        Select this many currently recent chats
  --beeper-token-file <path>     Read Beeper token from this private file
  --no-desktop                   Disable foreground observation in the profile
  --minutes <number>             Watch duration, up to 60
  --continuous                  Run until stopped
  --screenshots                  Include the main display in watch requests
  --intake-port <port>           Enable authenticated loopback observations
  --intake-token-file <path>     Read the phone token from a private file
`;

function useAccounts({ codexBin, claudeDir }: Config) {
  if (codexBin) process.env.JARVIS_CODEX_BIN = codexBin;
  if (claudeDir) process.env.JARVIS_CLAUDE_DIR = claudeDir;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      state: { type: 'string' }, provider: { type: 'string' },
      'codex-bin': { type: 'string' }, 'claude-dir': { type: 'string' }, browser: { type: 'string', multiple: true },
      files: { type: 'string', multiple: true }, 'file-names': { type: 'boolean' }, 'file-contents': { type: 'boolean' }, 'browser-details': { type: 'boolean' }, 'telegram-settings': { type: 'string' },
      'beeper-chat': { type: 'string', multiple: true }, 'beeper-recent': { type: 'string' }, 'beeper-token-file': { type: 'string' },
      'no-desktop': { type: 'boolean' },
      minutes: { type: 'string' }, continuous: { type: 'boolean' }, screenshots: { type: 'boolean' }, 'intake-port': { type: 'string' }, 'intake-token-file': { type: 'string' },
      help: { type: 'boolean', short: 'h' }, approve: { type: 'boolean' },
    },
  });
  const [command, ...args] = positionals;
  if (!command || values.help) {
    console.log(help);
    return;
  }
  const directory = values.state ?? join(homedir(), 'Library', 'Application Support', 'Rufus', 'v4');
  const state = openState(directory);
  const { decisions } = state.read();
  const tree = openTree(directory);
  const printGuess = (id: string, guess: Guess, actionStatus?: string) => console.log(JSON.stringify({ id, ...guess, actionStatus }));

  switch (command) {
    case 'investigate': {
      const [project, report, ...files] = args;
      if (!project || !report) throw new Error('Supply a project directory, report, and approved files.');
      loadConfig(directory);
      console.log(queueInvestigation(state, resolve(project), files, report));
      break;
    }
    case 'learn-now':
      console.log(JSON.stringify(nightlyTick(directory, state, new Date(), 0) ?? { alreadyRan: true }));
      break;
    case 'jobs':
      console.log(JSON.stringify([...state.read().jobs.values()], null, 2));
      break;
    case 'proposal':
      if (args.length !== 1) throw new Error('Supply a proposal ID.');
      console.log(JSON.stringify(await readBugProposal(directory, args[0]), null, 2));
      break;
    case 'setup': {
      if (args.length) throw new Error('Setup takes options only.');
      const existing = existsSync(join(directory, 'config.json')) ? loadConfig(directory) : initialConfig;
      if (values.browser?.some(browser => !['yab', 'ardia'].includes(browser))) throw new Error('Choose yab or ardia.');
      const settings = values['telegram-settings'];
      const config = {
        ...existing,
        provider: values.provider ?? existing.provider,
        codexBin: values['codex-bin'] ? resolve(values['codex-bin']) : existing.codexBin,
        claudeDir: values['claude-dir'] ? resolve(values['claude-dir']) : existing.claudeDir,
        intakePort: values['intake-port'] === undefined ? existing.intakePort : Number(values['intake-port']),
        intakeTokenFile: values['intake-token-file'] ? resolve(values['intake-token-file']) : existing.intakeTokenFile,
        desktop: values['no-desktop'] ? false : existing.desktop,
        browsers: values.browser ?? existing.browsers,
        includeFileNames: values['file-names'] ?? existing.includeFileNames,
        includeFileContents: values['file-contents'] ?? existing.includeFileContents,
        includeBrowserDetails: values['browser-details'] ?? existing.includeBrowserDetails,
        files: values.files ? canonicalFileRoots(values.files) : existing.files,
        telegramSettings: settings && settings !== 'env' ? resolve(settings) : settings ?? existing.telegramSettings,
        beeperChats: values['beeper-chat'] ?? existing.beeperChats,
        beeperTokenFile: values['beeper-token-file'] ? resolve(values['beeper-token-file']) : existing.beeperTokenFile,
      };
      if (values['beeper-recent'] !== undefined) {
        if (values['beeper-chat']) throw new Error('Choose explicit Beeper chats or recent chats.');
        const token = (config.beeperTokenFile ? readFileSync(config.beeperTokenFile, 'utf8') : process.env.BEEPER_ACCESS_TOKEN)?.trim();
        if (!token) throw new Error('Supply a private Beeper token file.');
        config.beeperChats = await recentBeeperChatIds(token, Number(values['beeper-recent']), AbortSignal.timeout(7000));
        if (!config.beeperChats.length) throw new Error('Beeper returned no recent chats.');
      }
      if (config.intakePort !== undefined && (!Number.isInteger(config.intakePort) || config.intakePort < 1 || config.intakePort > 65535
        || !config.intakeTokenFile || readFileSync(config.intakeTokenFile, 'utf8').trim().length < 24)) {
        throw new Error('A configured intake needs a valid port and a private token file with at least 24 characters.');
      }
      createModel(config.provider);
      configuredSources(config);
      configuredTelegram(config);
      saveConfig(directory, config);
      console.log('Rufus profile saved.');
      break;
    }
    case 'doctor': {
      const config = loadConfig(directory);
      const signal = AbortSignal.timeout(15_000);
      const telegram = configuredTelegram(config);
      const sources = configuredSources(config);
      await Promise.all([
        ...sources.map(async source => {
          const name = source.id.split(':')[0];
          try {
            await source.poll(undefined, signal);
            console.log(name + ': connected');
          } catch {
            process.exitCode = 1;
            console.log(name + ': unavailable');
          }
        }),
        (async () => {
          if (!telegram) return console.log('telegram: unconfigured');
          try {
            const health = await telegram.probe(signal);
            console.log(health.webhookActive ? 'telegram: connected, active webhook blocks polling' : 'telegram: connected');
            if (health.webhookActive) process.exitCode = 1;
          } catch (error) {
            process.exitCode = 1;
            console.log(error instanceof Error ? error.message : 'telegram: unavailable');
          }
        })(),
      ]);
      if (!config.beeperChats.length) console.log('beeper: unconfigured');
      break;
    }
    case 'start':
      loadConfig(directory);
      await startService(directory);
      console.log('Rufus login service started.');
      break;
    case 'status':
      console.log(await serviceStatus(directory));
      break;
    case 'stop':
      await stopService(directory);
      console.log('Rufus stopped.');
      break;
    case 'replay': {
      if (args.length !== 1 || values.screenshots || (values.provider && values.provider !== 'fake')) {
        throw new Error('Replay takes one observation JSON file and uses the offline provider.');
      }
      const observation = parseObservation(JSON.parse(readFileSync(args[0], 'utf8')));
      const result = await thinkOnce({
        state, observation, think: createModel('fake').think, signal: AbortSignal.timeout(5000), rateLimit: false,
      });
      if (result) printGuess(result.id, result.guess);
      break;
    }
    case 'run':
    case 'watch': {
      if (args.length) throw new Error('Watch takes options only.');
      const config = command === 'run' ? loadConfig(directory) : undefined;
      if (config) useAccounts(config);
      const model = createModel(values.provider ?? config?.provider ?? 'fake');
      const port = values['intake-port'] === undefined ? config?.intakePort : Number(values['intake-port']);
      if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535 || (!config && values.screenshots))) {
        throw new Error('Intake requires a valid TCP port and cannot use local screenshots.');
      }
      const tokenFile = values['intake-token-file'] ?? config?.intakeTokenFile;
      const intake = port === undefined ? undefined : await openIntake(port,
        tokenFile ? readFileSync(tokenFile, 'utf8').trim() : process.env.JARVIS_INTAKE_TOKEN ?? '');
      const observer = config ? connectedObserver({
        state, sources: [...configuredSources(config), ...(intake ? [{ id: 'phone', poll: intake.poll }] : [])],
        telegram: configuredTelegram(config),
        desktop: config.desktop ? observeMac : undefined,
        onError: message => console.error(message),
      }) : intake?.observe ?? observeMac;
      if (intake) console.log(`Listening on 127.0.0.1:${intake.port}.`);
      const controller = new AbortController();
      const stop = () => controller.abort();
      const stopTime = config?.desktop
        ? trackTime({ directory, look: lookForTime, signal: controller.signal, onError: message => console.error(message) }) : undefined;
      let work: Promise<unknown> | undefined;
      let nextNightlyCheck = 0;
      let nextMeasureCheck = 0;
      const workers = config ? setInterval(() => {
        if (controller.signal.aborted) return;
        if (Date.now() >= nextNightlyCheck) {
          nextNightlyCheck = Date.now() + 60_000;
          try {
            const result = nightlyTick(directory, state);
            if (result) console.log(`Nightly learning · ${result.promoted} rules promoted, ${result.replayed} cases replayed`);
          } catch {
            console.error('Nightly learning failed verification.');
          }
        }
        if (work) return;
        work = investigateNext(directory, model, controller.signal).then(async result => {
          if (result) return console.log(`Investigation ${result.id} · ${result.status}`);
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180_000)]);
          try {
            if (Date.now() >= nextMeasureCheck) {
              nextMeasureCheck = Date.now() + 3_600_000;
              const measured = await measureTree({ state, signal });
              if (measured) console.log(`Tree · measured ${measured.measured.length}`);
            }
            const grown = await growTree({ state, think: model.think, signal });
            if (grown) console.log(`Tree · ${grown.added.length} added, ${grown.removed.length} removed, ${grown.measured ? 'measured' : 'not measured'}`);
          } catch (error) {
            if (!controller.signal.aborted) console.error('Tree: ' + (error instanceof Error ? error.message : 'could not work on it.'));
          }
        }).catch(() => console.error('Investigation worker could not read state.')).finally(() => { work = undefined; });
      }, 5000) : undefined;
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        const count = await watch({
          directory, signal: controller.signal, observe: observer,
          think: model.think,
          onGuess: config ? (id, _guess, status) => console.log(`Decision ${id}${status ? ' · ' + status : ''}`) : printGuess,
          onError: config ? error => console.error(error instanceof Error ? error.message : 'Decision failed.') : undefined,
          capture: values.screenshots ? captureMac : undefined,
          continuous: values.continuous || (command === 'run' && values.minutes === undefined),
          minutes: values.minutes === undefined ? undefined : Number(values.minutes),
        });
        console.log(`Watch ended after ${count} model calls.`);
      } finally {
        clearInterval(workers);
        stop();
        stopTime?.();
        await work;
        intake?.close();
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
      break;
    }
    case 'trust': {
      const [name, level] = args;
      if (args.length !== 2 || (level !== 'suggest' && level !== 'ask' && level !== 'act')) {
        throw new Error('Supply a capability and trust level.');
      }
      const capability = readCapability(name);
      state.update(snapshot => ({
        event: { kind: 'trust', capability, grant: setTrust(snapshot.grants, capability, level, handsDigest()).get(capability) },
        value: level,
      }));
      break;
    }
    case 'act': {
      if (args.length !== 2) throw new Error('Supply a capability and an argument.');
      const result = await performAction({
        capability: readCapability(args[0]), argument: args[1], grants: state.read().grants,
        digest: handsDigest(), approved: values.approve ?? false, signal: AbortSignal.timeout(20_000),
      });
      console.log(result);
      break;
    }
    case 'history':
      console.log(JSON.stringify([...decisions].map(([id, decision]) => ({ id, ...decision })), null, 2));
      break;
    case 'tree':
      console.log(showTree(tree.read()) || 'The tree is empty. Start with: want "<what you want>"');
      break;
    case 'want': {
      if (args.length < 1 || args.length > 2) throw new Error('Say what you want. You can also add a parent ID.');
      const added = tree.change(branches => ({ kind: 'add', branch: addBranch(branches, args[1] ?? null, args[0], 'owner', args[0]) }));
      console.log(added!.branch.id);
      break;
    }
    case 'change':
      if (args.length !== 2) throw new Error('Supply a branch ID and what you want now.');
      tree.change(branches => ({
        kind: 'change', before: structuredClone(branches.find(branch => branch.id === args[0])),
        branch: changeBranch(branches, args[0], args[1], args[1]),
      }));
      break;
    case 'remove':
      if (args.length !== 1) throw new Error('Supply a branch ID.');
      tree.change(branches => ({ kind: 'remove', removed: removeBranch(branches, args[0]) }));
      break;
    case 'reading': {
      if (args.length !== 2 || !args[1].trim()) throw new Error('Supply a branch ID and a number.');
      const value = Number(args[1]);
      tree.change(branches => ({
        kind: 'reading', branch: addReading(branches, args[0], { at: new Date().toISOString(), value }).id, value,
      }));
      break;
    }
    case 'grow': {
      const times = args.length ? Number(args[0]) : 1;
      if (args.length > 1 || !Number.isInteger(times) || times < 1 || times > 10) throw new Error('Choose a number from 1 to 10.');
      const config = loadConfig(directory);
      useAccounts(config);
      const model = createModel(values.provider ?? config.provider);
      for (let index = 0; index < times; index++) {
        if (!await growTree({ state, think: model.think, signal: AbortSignal.timeout(180_000), quietMs: 0 })) break;
      }
      console.log(showTree(tree.read()));
      break;
    }
    case 'correct':
      if (args.length !== 2) throw new Error('Supply a saved decision ID and a correction.');
      correct(state, args[0], args[1]);
      break;
    case 'teach': {
      if (args.length !== 4) throw new Error('Supply a decision ID, activity, priority, and response.');
      const [id, doing, matters, jarvis] = args;
      correct(state, id, jarvis, readGuess({ doing, matters, jarvis }));
      break;
    }
    case 'actions': {
      const { actions } = state.read();
      console.log(JSON.stringify([...actions].map(([id, action]) => ({
        id, status: action.status, at: action.at, proposal: decisions.get(id)?.guess.action,
      })), null, 2));
      break;
    }
    case 'approve':
    case 'dismiss': {
      if (args.length !== 1) throw new Error('Supply one pending decision ID.');
      const status = await dispatchDecision({
        state, id: args[0], signal: AbortSignal.timeout(25_000),
        approve: command === 'approve', dismiss: command === 'dismiss',
      });
      console.log(status ?? 'Already resolved.');
      break;
    }
    default:
      throw new Error(`Unknown command ${command}. Use --help.`);
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
