import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const topics = [
  [/learn|correct|night|rewrite|teach/i, ['nightly.ts', 'learning.ts', 'loop.ts']],
  [/tree|gap|branch|measur|grow/i, ['tree.ts', 'grow.ts']],
  [/priorit|decid|think|mind/i, ['mind.ts', 'loop.ts']],
  [/action|trust|approv|browser/i, ['hands.ts', 'trust.ts', 'loop.ts']],
  [/telegram|connect|source|file|beeper|location/i, ['connect.ts', 'config.ts', 'intake.ts']],
  [/model|codex|prompt/i, ['providers.ts', 'codex-model.ts', 'command-model.ts']],
] as const;

export function inspectSelf(question: string) {
  if (!/\b(you|your|yourself|rufus)\b/i.test(question)
    || !/\b(how|what|why|where|which|can|do|are|explain|show|describe|code|source|capabilities)\b/i.test(question)) return;
  const files = [...new Set(topics.filter(([pattern]) => pattern.test(question)).flatMap(([, paths]) => [...paths]))];
  if (!files.length && !/yourself|rufus|code|capabilities|your (?:own )?(?:runtime|implementation)/i.test(question)) return;
  const selected = files.length ? files.slice(0, 4) : ['mind.ts', 'loop.ts', 'cli.ts'];
  return selected.flatMap(path => {
    let source: string;
    try {
      source = readFileSync(join(import.meta.dirname, path), 'utf8');
    } catch {
      return [];
    }
    return [{
      path, sha256: createHash('sha256').update(source).digest('hex'),
      excerpt: source.slice(0, 9000), truncated: source.length > 9000,
    }];
  });
}
