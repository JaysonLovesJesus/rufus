import { mkdirSync, readFileSync, renameSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** A private JSON file. Only one program can change it at a time. */
export function openStore<T>(directory: string, name: string, empty: () => T) {
  const file = join(directory, name + '.json');

  function read(): T {
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return empty();
    }
  }

  function lock(path: string) {
    for (let tries = 0; ; tries++) {
      try {
        return mkdirSync(path, { mode: 0o700 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || tries >= 100) throw error;
        try {
          // Changes take milliseconds, so an old lock is from something that crashed.
          if (Date.now() - statSync(path).mtimeMs > 10_000) rmdirSync(path);
        } catch {
          // It was just unlocked.
        }
        pause(20);
      }
    }
  }

  /** Return undefined to leave the file alone. */
  function change<R>(edit: (value: T) => R | undefined): R | undefined {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, name + '.lock');
    lock(path);
    try {
      const value = read();
      const result = edit(value);
      if (result === undefined) return;
      writeFileSync(file + '.tmp', JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flush: true });
      renameSync(file + '.tmp', file);
      return result;
    } finally {
      rmdirSync(path);
    }
  }

  return { read, change };
}
