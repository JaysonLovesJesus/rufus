import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { once } from 'node:events';
import { parseObservation } from './macos.ts';
import type { Observation } from './observation.ts';

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > 8192) throw new Error('Request is too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}

export async function openIntake(port: number, token: string) {
  if (token.length < 24) throw new Error('Set JARVIS_INTAKE_TOKEN to a random string of at least 24 characters.');
  const expected = Buffer.from(`Bearer ${token}`);
  let last: { observation: Observation; at: number } | undefined;
  const server = createServer({ requestTimeout: 10_000 }, async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/observation') {
      response.writeHead(404).end();
      return;
    }
    const actual = Buffer.from(request.headers.authorization ?? '');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      response.writeHead(401).end();
      return;
    }
    try {
      const observation = parseObservation(await readBody(request));
      if (observation.app === 'Phone' && /^GPS: -?\d{1,3}\.\d{5}, -?\d{1,3}\.\d{5} \(±\d+ m\)$/.test(observation.title)) {
        observation.location = true;
        observation.detail = observation.title;
      }
      last = { observation: { ...observation, sourceEventId: randomUUID() }, at: Date.now() };
      response.writeHead(202).end();
    } catch {
      response.writeHead(400).end();
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected a loopback TCP address.');
  return {
    port: address.port,
    async poll(cursor: unknown) {
      const observation = last && Date.now() - last.at < 900_000 ? last.observation : undefined;
      if (!observation || observation.sourceEventId === cursor) return { cursor, observations: [] };
      return { cursor: observation.sourceEventId, observations: [observation] };
    },
    observe: async () => last && Date.now() - last.at < 60_000 ? last.observation : null,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
