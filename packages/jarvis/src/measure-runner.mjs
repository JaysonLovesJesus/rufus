// Runs AI's measurement code. measure.ts starts this without access to files, the internet or other programs.
import { createContext, runInContext } from 'node:vm';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const { code, seen, now } = JSON.parse(input);
// Only text goes in, so the code can't use an object to reach anything outside.
const context = createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false } });
const data = JSON.stringify(JSON.stringify({ seen, now }));
const value = runInContext(`"use strict";
${code}
;(() => {
  const { seen, now } = JSON.parse(${data});
  const value = measure(seen, now);
  return typeof value === 'number' ? value : null;
})()`, context, { timeout: 2000 });
if (typeof value === 'number' && Number.isFinite(value)) process.stdout.write(String(value));
