import { existsSync, readFileSync, realpathSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createSources } from './sources.ts';
import { createTelegram } from './telegram.ts';

export interface Config {
  version: 1;
  provider: string;
  codexBin?: string;
  /** The Claude account folder for claude-cli. */
  claudeDir?: string;
  desktop: boolean;
  intakePort?: number;
  intakeTokenFile?: string;
  browsers: string[];
  files: string[];
  includeFileNames?: boolean;
  includeFileContents?: boolean;
  includeBrowserDetails?: boolean;
  telegramSettings?: string;
  beeperChats: string[];
  beeperTokenFile?: string;
}

export const initialConfig: Config = {
  version: 1, provider: 'codex-cli', desktop: process.platform === 'darwin',
  browsers: [], files: [], beeperChats: [],
};

export function loadConfig(directory: string): Config {
  const file = join(directory, 'config.json');
  if (!existsSync(file)) throw new Error('Run setup to create this Rufus profile.');
  const config = JSON.parse(readFileSync(file, 'utf8')) as Config;
  if (config.version !== 1) throw new Error('Unsupported Rufus profile version.');
  return config;
}

export function saveConfig(directory: string, config: Config) {
  const file = join(directory, 'config.json');
  const candidate = join(directory, `config-${randomUUID()}.tmp`);
  writeFileSync(candidate, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  renameSync(candidate, file);
}

export function canonicalFileRoots(roots: string[]) {
  return [...new Set(roots.map(root => realpathSync(root)))];
}

export function configuredSources(config: Config) {
  const token = (config.beeperTokenFile ? readFileSync(config.beeperTokenFile, 'utf8') : process.env.BEEPER_ACCESS_TOKEN)?.trim();
  if (config.beeperChats.length && !token) throw new Error('Beeper needs BEEPER_ACCESS_TOKEN or a token file.');
  return createSources({
    fileRoots: config.files,
    includeFileNames: config.includeFileNames,
    includeFileContents: config.includeFileContents,
    includeBrowserDetails: config.includeBrowserDetails,
    ardia: config.browsers.includes('ardia') ? {} : undefined,
    yabHistory: config.browsers.includes('yab') ? join(homedir(), 'Library', 'Application Support', 'Yab', 'history.json') : undefined,
    beeper: config.beeperChats.length && token ? { token, chatIds: config.beeperChats } : undefined,
  });
}

export function configuredTelegram(config: Config) {
  if (!config.telegramSettings) return;
  const settings = new Map<string, string>();
  if (config.telegramSettings !== 'env') {
    const text = readFileSync(config.telegramSettings, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const match = /^(?:export\s+)?(TELEGRAM_BOT_TOKEN|TELEGRAM_OWNER_CHAT)\s*=\s*(.*?)\s*$/.exec(line.trim());
      if (match) settings.set(match[1], match[2].replace(/^(['"])(.*)\1$/, '$2'));
    }
  }
  const token = settings.get('TELEGRAM_BOT_TOKEN') ?? process.env.TELEGRAM_BOT_TOKEN;
  const ownerChatId = settings.get('TELEGRAM_OWNER_CHAT') ?? process.env.TELEGRAM_OWNER_CHAT;
  if (!token || !ownerChatId) throw new Error('Telegram needs TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_CHAT.');
  return createTelegram({ token, ownerChatId, longPollSeconds: 0 });
}
