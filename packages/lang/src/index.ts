export * from './ast';
export * from './lexer';
export * from './parser';
export * from './checker';
export * from './codegen';
export * from './build';
export * from './runtime';
export * from './claude-provider';

import { parse } from './parser';
import { compile } from './codegen';
import type { Diagnostic } from './ast';
import type { RufusRuntime } from './runtime';

/**
 * Compile and instantiate a `.rf` source file in-process against a RufusRuntime and host env.
 */
export function buildModule<T extends Record<string, unknown> = Record<string, unknown>>(
  source: string,
  file = '<inline>.rf',
): {
  diagnostics: Diagnostic[];
  code: string;
  instantiate: (rt: RufusRuntime, env?: Record<string, unknown>) => T;
} {
  const parsed = parse(source, file);
  const compiled = compile(parsed.program);
  const diagnostics = [...parsed.diagnostics, ...compiled.diagnostics];
  return {
    diagnostics,
    code: compiled.code,
    instantiate: (rt: RufusRuntime, env: Record<string, unknown> = {}) => {
      const fn = new Function('rt', 'env', compiled.moduleBody) as (
        rt: RufusRuntime,
        env: Record<string, unknown>,
      ) => T;
      return fn(rt, env);
    },
  };
}
