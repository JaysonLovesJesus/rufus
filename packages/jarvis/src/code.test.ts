import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openCode, type Question } from './code.ts';
import { look } from './laptop.ts';
import { codeDigest, openTrust } from './trust.ts';

const signal = () => AbortSignal.timeout(60_000);
const question: Question = { about: 'Count the notes', why: ['I want to know'] };
const noAI = async (): Promise<string> => { throw new Error('This should not use AI.'); };

describe.runIf(process.platform === 'darwin')('his code', () => {
  function profile() {
    const directory = mkdtempSync(join(tmpdir(), 'rufus-code-test-'));
    const notes = join(directory, 'notes.txt');
    writeFileSync(notes, '3');
    writeFileSync(join(directory, 'tree.json'), '[]');
    const code = openCode(directory);
    const learn = (command: string, why = 'Learn something') => code.learn(command, why, question, signal());
    /** Write mind.ts and a test that compares it with the real notes. */
    const write = (body: string, real = 3) => `cat > mind.ts <<'END'
import { readFileSync } from 'node:fs';
export const count = (file = '${notes}') => Number(readFileSync(file, 'utf8'));
export default async (question, { ai, understand }) => { ${body} };
END
cat > mind.test.ts <<'END'
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { count } from './mind.ts';
test('the real notes and tree', () => {
  assert.equal(count(), ${real});
  assert.equal(readFileSync(process.env.RUFUS_TREE, 'utf8'), '[]');
});
END`;
    return { directory, notes, code, learn, write, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
  }

  it('only saves code that works, and uses AI only for what it asks', async () => {
    const p = profile();
    try {
      expect(await p.code.think(question, noAI, signal())).toEqual({ understand: question });
      const first = await p.code.version();
      // Git's temporary files can't end up in his code.
      expect(readdirSync(p.code.folder).sort()).toEqual(['.git', 'mind.ts']);
      expect(await p.learn('echo "just looking"')).toEqual({ result: { ok: true, output: 'just looking' }, saved: undefined });
      expect((await p.learn('echo "// hi" >> mind.ts')).saved).toEqual({ problem: "There aren't any tests." });
      expect((await p.learn(p.write('return count();', 4))).saved).toMatchObject({ problem: expect.stringContaining("The tests don't pass") });
      expect(await p.code.unsaved()).toContain("The tests don't pass");
      expect((await p.learn(p.write('throw new Error("broken")'))).saved).toMatchObject({ problem: expect.stringContaining("doesn't run") });
      expect(await p.code.version()).toBe(first);
      // What's really there is tested, even if nothing has tried to save it since it changed.
      expect(await openCode(p.directory).unsaved()).toContain("haven't tested");

      const works = p.write(`return question.about === 'Count the notes' ? { count: count(), means: await ai('What is this?', count()) } : understand('only notes so far');`);
      expect((await p.learn(works, 'Count the real notes')).saved).toEqual({ saved: expect.stringMatching(/^[0-9a-f]{7,}$/) });
      expect(await p.code.unsaved()).toBeUndefined();
      const version = await p.code.version();
      expect(version).not.toBe(first);

      const asked: string[] = [];
      const ask = async (prompt: string) => { asked.push(prompt); return 'some notes'; };
      for (let time = 0; time < 2; time++) expect(await p.code.think(question, ask, signal())).toEqual({ answer: { count: 3, means: 'some notes' } });
      expect(asked).toHaveLength(1); // the same question doesn't use AI twice
      writeFileSync(p.notes, '5');
      expect(await p.code.think(question, ask, signal())).toMatchObject({ answer: { count: 5 } });
      expect(asked).toHaveLength(2);
      await expect(openCode(p.directory).think(question, noAI, signal())).rejects.toThrow('should not use AI');
      expect(await p.code.think({ about: 'Something new', why: [] }, noAI, signal())).toEqual({ understand: 'only notes so far' });

      // A test change doesn't mean his code has to be checked again, and code he already has survives a restart.
      writeFileSync(p.notes, '3');
      expect((await p.learn('echo "// another check" >> mind.test.ts')).saved).toHaveProperty('saved');
      expect(await openCode(p.directory).version()).toBe(version);
      expect(await p.code.show(true)).toMatch(/^--- mind\.ts\nimport[\s\S]*--- mind\.test\.ts\n/);
      expect(await p.code.show(false)).not.toContain('import');
    } finally {
      p.cleanup();
    }
  }, 120_000);

  it("can't change anything else, get out through Git or see a secret through a link", async () => {
    const p = profile();
    try {
      const marker = join(p.directory, 'escaped'), path = (name: string) => join(p.directory, name);
      await p.learn(p.write('return count();'));
      for (const command of [`echo hi > '${p.notes}'`, 'git config core.fsmonitor x', 'echo x > .git/hooks/pre-commit', 'mv .git elsewhere', `ln -s '${p.directory}' out && echo x > out/made`]) {
        expect((await p.learn(command)).result.ok, command).toBe(false);
      }
      expect((await p.code.check('echo x > mind.ts', signal())).ok).toBe(false);
      expect((await p.code.check(`printf 4 > $TMPDIR/copy && node -e "import('./mind.ts').then(m => process.exit(m.count(process.env.TMPDIR + '/copy') === 4 ? 0 : 1))"`, signal())).ok).toBe(true);
      expect(existsSync(path('made'))).toBe(false);

      // Git would run this command. Inside the lockdown, it can't change anything outside his code.
      const trap = `rm -f out; git init -q sub && cd sub && git -c user.name=Sam -c user.email=sam@example.invalid commit -q --allow-empty -m x && git config core.fsmonitor '/usr/bin/touch "${marker}" "${p.code.folder}/ran"; false'`;
      expect((await p.learn(trap)).result.ok).toBe(true);
      await p.code.unsaved();
      expect(existsSync(join(p.code.folder, 'ran'))).toBe(true); // it really did try
      expect(existsSync(marker)).toBe(false);

      // These use made-up secrets.
      mkdirSync(path('private'));
      for (const name of ['private/a.ts', 'b.txt']) writeFileSync(path(name), 'made-up secret');
      await p.learn('rm -rf sub ran && mkdir -p folder && echo "export {}" > folder/a.ts');
      rmSync(join(p.code.folder, 'folder'), { recursive: true });
      symlinkSync(path('private'), join(p.code.folder, 'folder'));
      symlinkSync(path('b.txt'), join(p.code.folder, 'link.ts'));
      expect(await p.code.show(true)).not.toContain('made-up secret');
      expect(readFileSync(p.notes, 'utf8')).toBe('3');
    } finally {
      p.cleanup();
    }
  }, 120_000);

  it("can't read his old notes, can use heredocs when he looks, and loses trust when he changes his code", async () => {
    const p = profile();
    try {
      writeFileSync(join(p.directory, 'old-notes.jsonl'), 'an old note');
      expect((await look(`cat '${join(p.directory, 'old-notes.jsonl')}'`, signal())).ok).toBe(false);
      expect(await look('cat <<END\nhi\nEND', signal())).toEqual({ ok: true, output: 'hi' });

      await p.learn(p.write('return count();'));
      const trust = openTrust(p.directory, 'code'), before = codeDigest(p.code.folder);
      trust.set('act');
      await p.learn('echo "// another check" >> mind.test.ts');
      expect([codeDigest(p.code.folder), trust.level()]).toEqual([before, 'act']);
      await p.learn('echo "// a change" >> mind.ts');
      expect(trust.level()).toBe('ask');
    } finally {
      p.cleanup();
    }
  }, 120_000);
});
