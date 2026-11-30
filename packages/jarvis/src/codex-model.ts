import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Model } from './providers.ts';

export function codexModel(instructions: string, executable = process.env.JARVIS_CODEX_BIN ?? 'codex'): Model {
  return {
    async think(brief, signal) {
      signal.throwIfAborted();
      const directory = await mkdtemp(join(tmpdir(), 'rufus-codex-'));
      try {
        const input = brief as { observation?: { screenshot?: { base64: string } } } | null;
        const image = input?.observation?.screenshot?.base64;
        // Replace Codex's coding instructions and leave out its skills and other instructions. It still adds a list of
        // tools, and a short note that Rufus needs for the date and time zone.
        const base = join(directory, 'instructions.md');
        await writeFile(base, 'Follow the message you are given.\n', { mode: 0o600 });
        const args = [
          'exec', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check',
          '--sandbox', 'read-only', '--json', '-c', 'web_search="disabled"', '-c', 'mcp_servers={}',
          '-c', 'model_instructions_file=' + JSON.stringify(base),
          ...['skills.include_instructions', 'include_permissions_instructions', 'include_collaboration_mode_instructions',
            'include_apps_instructions', 'agents.enabled'].flatMap(key => ['-c', key + '=false']),
          ...['shell_tool', 'unified_exec', 'apps', 'plugins', 'hooks', 'multi_agent', 'goals', 'in_app_browser']
            .flatMap(feature => ['--disable', feature]),
        ];
        if (image) {
          const path = join(directory, 'screen.jpg');
          await writeFile(path, Buffer.from(image, 'base64'), { mode: 0o600 });
          args.push('--image', path);
        }
        const data = image ? { ...input, observation: { ...input?.observation, screenshot: undefined } } : brief;
        const stdout = await new Promise<string>((resolve, reject) => {
          const child = execFile(executable, [...args, '-'], { cwd: directory, signal, maxBuffer: 512_000 },
            (error, output, stderr) => {
              if (error) {
                if (signal.aborted) reject(signal.reason);
                else if ((error as NodeJS.ErrnoException).code === 'ENOENT') reject(new Error('Install or configure the Codex CLI executable.'));
                else if (/usage limit|rate limit|quota/i.test(stderr + output)) reject(new Error('Codex is rate limited.'));
                else reject(new Error('Codex CLI failed. Check its login and version.'));
                return;
              }
              resolve(output);
            });
          child.stdin?.on('error', () => {});
          child.stdin?.end(instructions + '\n\nObservation data:\n' + JSON.stringify(data));
        });
        const events = stdout.trim().split('\n').map(line => JSON.parse(line));
        if (!events.some(event => event.type === 'turn.completed')
          || events.some(event => event.type.startsWith('item.') && !['agent_message', 'reasoning'].includes(event.item?.type))) {
          throw new Error('Codex did not complete an observation-only turn.');
        }
        const answer = events.reverse().find(event => event.type === 'item.completed' && event.item.type === 'agent_message')?.item.text;
        return JSON.parse(answer);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}
