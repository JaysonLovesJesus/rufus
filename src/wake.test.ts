import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openLog } from './log.ts';
import { prepareWake, wakeUp } from './wake.ts';

it('knows why he woke up without using AI', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'rufus-wake-'));
  try {
    const code = join(directory, 'code'), state = join(directory, 'state');
    mkdirSync(code);
    const git = (...args: string[]) => execFileSync('git', ['-C', code, '-c', 'user.name=Sam', '-c', 'user.email=sam@example.invalid', ...args]);
    const commit = (message: string) => {
      writeFileSync(join(code, 'mind.ts'), message);
      git('add', '.');
      git('commit', '-qm', message + '\n\nMore details');
    };
    git('init', '-q');
    commit('First version');
    let time = Date.parse('2026-01-01T12:00:00.000Z');
    const log = openLog(state, () => time);
    const wake = (bootedAt = 0) => {
      const result = wakeUp(state, log, bootedAt);
      log.add({ kind: 'started', why: result.why });
      return result.message;
    };
    expect(wake()).toBe("I'm awake for the first time.");

    await prepareWake(state, code, 'Setting up updates.');
    expect(wake()).toBe("I'm back. I was restarted.\n\nSetting up updates.");
    commit('Understand first');
    commit('Tell the owner about big things');
    await prepareWake(state, code);
    expect(wake()).toBe("I'm back. I was updated.\n\nWhat changed:\n- Understand first\n- Tell the owner about big things");
    await prepareWake(state, code, ' You asked me to. ');
    expect(wake()).toBe("I'm back. I was restarted. My code is the same.\n\nYou asked me to.");
    writeFileSync(join(code, 'mind.ts'), 'Not saved in Git');
    await prepareWake(state, code);
    expect(wake()).toContain("- Some changes that aren't saved in Git yet");

    time += 60_000;
    expect(wake(time - 1)).toContain('Your Mac restarted.');
    // If he keeps stopping, he only says it once until he's working again.
    expect(wake()).toContain("I stopped unexpectedly");
    expect(wake()).toBeUndefined();
    log.add({ kind: 'thought', why: 'x', move: 'look', provider: 'fake' });
    expect(wake()).toContain('I stopped unexpectedly');

    await prepareWake(state, directory); // it isn't in Git, so he can't say whether his code changed
    expect(wake()).toBe("I'm back. I was restarted.");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
