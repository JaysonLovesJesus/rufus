// Runs Rufus's mind in the lockdown. It talks to AI through the program that started it, so it doesn't need the internet.
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const send = message => process.stdout.write('\u0001' + JSON.stringify(message) + '\n');
class Understand extends Error {}
const thought = JSON.parse((await lines.next()).value);
try {
  const { default: think } = await import(pathToFileURL(process.argv[2]).href);
  const answer = await think(thought, {
    async ai(question, about) {
      send({ ai: { question: String(question), about } });
      return JSON.parse((await lines.next()).value);
    },
    understand(what) {
      throw Object.assign(new Understand(), { what });
    },
  });
  send(answer === undefined ? { understand: thought } : { answer });
} catch (error) {
  send(error instanceof Understand ? { understand: error.what } : { broken: String(error?.stack ?? error).slice(0, 1500) });
}
process.exit(0);
