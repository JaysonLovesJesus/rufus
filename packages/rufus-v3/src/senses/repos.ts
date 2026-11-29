import * as path from 'node:path';
import type { V3Event } from '../store';
import type { Sense, SensePollContext } from './types';
import { errorMessage, runCommand, shortHash, type CommandRunner } from './util';

export type RepoConfig = string | { path: string; name?: string };

export interface ReposSenseOptions {
  repos: RepoConfig[];
  run?: CommandRunner;
  id?: string;
  intervalMs?: number;
  /** Deadline for each git command. */
  commandTimeoutMs?: number;
}

const MAX_STATUS_LINES = 30;

export class ReposSense implements Sense {
  readonly id: string;
  readonly source = 'repos';
  readonly intervalMs: number;

  private readonly repos: Array<{ path: string; name: string }>;
  private readonly run: CommandRunner;
  private readonly commandTimeoutMs: number;

  constructor(opts: ReposSenseOptions) {
    this.id = opts.id ?? 'repos';
    this.intervalMs = opts.intervalMs ?? 5 * 60_000;
    this.run = opts.run ?? runCommand;
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 10_000;
    this.repos = opts.repos.map((repo) => {
      const config = typeof repo === 'string' ? { path: repo } : repo;
      const resolved = path.resolve(config.path);
      return { path: resolved, name: config.name ?? path.basename(resolved) };
    });
  }

  /** One broken repo only degrades health; the poll fails when every repo does. */
  async poll(ctx: SensePollContext): Promise<V3Event[]> {
    const results = await Promise.allSettled(this.repos.map((repo) => this.readRepo(repo, ctx)));
    const events: V3Event[] = [];
    const errors: string[] = [];
    results.forEach((result, i) => {
      if (result.status === 'fulfilled') events.push(...result.value);
      else errors.push(`${this.repos[i].name}: ${errorMessage(result.reason)}`);
    });

    if (errors.length > 0 && errors.length === this.repos.length) {
      throw new Error(errors.join('; '));
    }
    errors.forEach((message) => ctx.warn(message));
    return events;
  }

  private async git(repoPath: string, args: string[], ctx: SensePollContext): Promise<string> {
    const { stdout } = await this.run(
      'git',
      // --no-optional-locks: never contend for the index lock with the owner's own git.
      ['--no-optional-locks', '-C', repoPath, ...args],
      {
        timeoutMs: this.commandTimeoutMs,
        signal: ctx.signal,
        env: { GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      },
    );
    return stdout;
  }

  private async readRepo(
    repo: { path: string; name: string },
    ctx: SensePollContext,
  ): Promise<V3Event[]> {
    const status = (await this.git(repo.path, ['status', '--short'], ctx)).trimEnd();
    let log = '';
    try {
      log = await this.git(
        repo.path,
        ['log', '-n', '5', '--pretty=format:%H%x1f%an%x1f%aI%x1f%s'],
        ctx,
      );
    } catch (err) {
      if (!/does not have any commits yet/.test(errorMessage(err))) throw err;
    }

    const key = shortHash(repo.path);
    const commits = log
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [hash, author, date, ...subject] = line.split('\x1f');
        return { hash, author, date, subject: subject.join('\x1f') };
      });

    // Oldest first, so consumers see history in order.
    const events: V3Event[] = [...commits].reverse().map((c) => ({
      id: `git_${key}_commit_${c.hash}`,
      source: this.source,
      from: c.author,
      subject: `${repo.name}: ${c.subject}`,
      body: `Commit ${c.hash.slice(0, 8)} in ${repo.name} by ${c.author}: ${c.subject}`,
      at: c.date,
      meta: { kind: 'commit', repo: repo.name, path: repo.path, hash: c.hash },
    }));

    if (status) {
      const lines = status.split('\n');
      const more = lines.length - MAX_STATUS_LINES;
      const head = commits[0]?.hash.slice(0, 12) ?? 'empty';
      events.push({
        id: `git_${key}_status_${head}_${shortHash(status)}`,
        source: this.source,
        subject: `${repo.name}: ${lines.length} uncommitted change(s)`,
        body: [
          `Uncommitted changes in ${repo.name}:`,
          ...lines.slice(0, MAX_STATUS_LINES),
          ...(more > 0 ? [`…and ${more} more`] : []),
        ].join('\n'),
        at: ctx.now.toISOString(),
        meta: { kind: 'status', repo: repo.name, path: repo.path, changes: lines.length },
      });
    }
    return events;
  }
}
