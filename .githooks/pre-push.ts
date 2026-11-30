// Checks exactly what's being pushed, not what happens to be in the folder.
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1e8 });
const stop = (why: string): never => {
  console.error(`\nNot pushed: ${why}\nFix it, commit the fix, then push again.`);
  process.exit(1);
};
const secret = /\/Users\/[a-z]|\bsk-[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\b\d{8,10}:[A-Za-z0-9_-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY/;
const root = git('rev-parse', '--show-toplevel').trim();
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));

for (const line of readFileSync(0, 'utf8').trim().split('\n').filter(Boolean)) {
  const [, commit] = line.split(' ');
  if (/^0+$/.test(commit)) continue; // deleting a branch
  for (const sha of git('rev-list', commit, '--not', '--remotes').trim().split('\n').filter(Boolean)) {
    const added = git('show', '--format=', '--unified=0', '--no-color', sha, '--', '.', ':!pnpm-lock.yaml');
    if (added.split('\n').some((l) => l.startsWith('+') && secret.test(l))) stop(`commit ${sha.slice(0, 7)} has a home folder path or key in it.`);
    const author = git('show', '-s', '--format=%ae %ce', sha).trim();
    if (author !== 'noreply@rufus.invalid noreply@rufus.invalid') stop(`commit ${sha.slice(0, 7)} isn't from Rufus Contributors.`);
  }
  const copy = mkdtempSync(join(tmpdir(), 'rufus-push-'));
  try {
    execFileSync('tar', ['-x', '-C', copy], { input: execFileSync('git', ['archive', commit], { maxBuffer: 1e8 }) });
    symlinkSync(join(root, 'node_modules'), join(copy, 'node_modules'));
    const check = spawnSync('pnpm', ['check'], { cwd: copy, encoding: 'utf8', env });
    if (check.status !== 0) stop(`\`pnpm check\` failed.\n${(check.stdout + check.stderr).trim().split('\n').slice(-12).join('\n')}`);
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}
console.error('Quality checks passed.');
