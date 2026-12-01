import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { act, hideSecrets, look } from './laptop.ts';

const signal = () => AbortSignal.timeout(20_000);

describe.runIf(process.platform === 'darwin')('the laptop', () => {
  it("can look at anything except secrets, but can't change anything or get out", async () => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), 'rufus-laptop-')));
    const other = spawn('/bin/sleep', ['60']);
    let connections = 0;
    const server = createServer(socket => { connections++; socket.destroy(); });
    try {
      await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
      const { port } = server.address() as { port: number };
      const path = (name: string) => join(directory, name);
      for (const folder of ['.ssh', 'Keychains', 'app/[token]', 'Library/Cookies', 'secrets']) mkdirSync(path(folder), { recursive: true });
      writeFileSync(path('notes.txt'), 'readable');
      writeFileSync(path('app/[token]/page.tsx'), 'code');
      const hidden = ['.ssh/id', '.env', '.env.local', 'Library/Cookies/data', 'secrets/list', 'telegram.secrets', 'stats_token.txt', '.friends-admin-key', 'auth.json', 'site.pem', '.credentials.json'];
      for (const name of hidden) writeFileSync(path(name), 'fake-contents');

      expect(await look(`cat '${path('notes.txt')}' '${path('app/[token]/page.tsx')}'`, signal())).toEqual({ ok: true, output: 'readablecode' });
      expect(await look('echo hi > "$TMPDIR/note" && cat "$TMPDIR/note" && sqlite3 :memory: "select 1 + 1"', signal())).toEqual({ ok: true, output: 'hi\n2' });
      for (const name of hidden) {
        const result = await look(`cat '${path(name)}'`, signal());
        expect(result.ok, name).toBe(false);
        expect(result.output, name).not.toContain('fake-contents');
      }
      // Links don't get around it.
      expect((await look(`ln -s '${path('.env')}' "$TMPDIR/x" && cat "$TMPDIR/x"`, signal())).output).not.toContain('fake-contents');

      // Each of these works without the lockdown, so the test is checking something real.
      const connect = `/usr/bin/nc -z 127.0.0.1 ${port}`, reach = `kill -0 ${other.pid}`, write = `echo x > '${path('made')}'`;
      for (const command of [connect, reach, write]) expect((await act(command, signal())).ok, command).toBe(true);
      rmSync(path('made'));
      const before = connections;
      const blocked = [
        connect, reach, write, `rm '${path('notes.txt')}'`, `chmod 600 '${path('notes.txt')}'`, '/usr/bin/open -g -a Calculator', "/usr/bin/open -g 'https://example.invalid'",
        'echo x | /usr/bin/pbcopy', "/usr/bin/osascript -e 'tell application \"Finder\" to get name of home'", `/bin/launchctl submit -l rufus.test -- /usr/bin/touch '${path('made')}'`,
        "/usr/bin/osascript -e 'do shell script \"/usr/bin/open -g -a Calculator\"'", '/usr/bin/sudo -n true',
      ];
      for (const command of blocked) expect((await look(command, signal())).ok, command).toBe(false);
      expect(connections).toBe(before);
      expect(existsSync(path('made'))).toBe(false);
      expect(existsSync(path('notes.txt'))).toBe(true);
      expect(other.exitCode).toBeNull();
    } finally {
      other.kill();
      server.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 60_000);

  it("doesn't pass along Rufus's keys, keeps output short and stops everything when asked", async () => {
    process.env.JARVIS_TEST_API_KEY = 'private-value';
    expect((await act('env', signal())).output).not.toContain('private-value');
    delete process.env.JARVIS_TEST_API_KEY;
    expect((await look('yes | head -c 50000', signal())).output.length).toBeLessThan(8200);
    expect(await look('exit 3', signal())).toEqual({ ok: false, output: 'Exit code 3' });
    const started = Date.now();
    const result = await look('sleep 20 & sleep 20', AbortSignal.timeout(300));
    expect(result).toEqual({ ok: false, output: 'Stopped.' });
    expect(Date.now() - started).toBeLessThan(5000);
  }, 20_000);
});

it('hides secrets in output without hiding normal text', () => {
  // These are built in pieces so they don't look like real keys to the push check.
  const key = 'sk' + '-abcdefghijklmnop1234', github = 'ghp' + '_abcdefghijklmnop1234', bot = '123456789' + ':' + 'A'.repeat(35);
  for (const secret of [key, github, bot]) expect(hideSecrets(`before ${secret} after`)).toBe('before [hidden] after');
  expect(hideSecrets('API_KEY="abcdefgh12345"')).toBe('API_KEY="[hidden]"');
  expect(hideSecrets('postgres://sam:pass1234@db.example')).toBe('postgres://sam:[hidden]@db.example');
  expect(hideSecrets('-----BEGIN ' + 'PRIVATE KEY-----\nabc')).toBe('[hidden]');
  expect(hideSecrets('The token page has 3 keys.')).toBe('The token page has 3 keys.');
});
