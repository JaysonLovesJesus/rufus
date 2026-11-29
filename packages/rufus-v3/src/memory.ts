import * as fs from 'node:fs';
import * as path from 'node:path';
import type { TraceRecord, V3Event } from './store';

export interface MemoryEntry {
  id: string;
  at: string;
  source: string;
  text: string;
  meta?: Record<string, unknown>;
}

export interface MemoryHit extends MemoryEntry {
  score: number;
}

const DAY_MS = 86_400_000;
const tokenize = (text: string): string[] =>
  text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function readRows<T>(file: string): T[] {
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }

  const rows: T[] = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line);
      if (row && typeof row === 'object') rows.push(row as T);
    } catch {
      // A partial or malformed JSONL record does not hide other records.
    }
  }
  return rows;
}

function eventText(event: V3Event): string {
  return [event.from, event.subject, event.body]
    .filter((value): value is string => typeof value === 'string')
    .join(' ');
}

function timestamp(at: string): number {
  return Date.parse(at) || 0;
}

export class MemoryIndex {
  private readonly workspaceDir: string;

  constructor(workspaceDir: string) {
    this.workspaceDir = path.resolve(workspaceDir);
  }

  add(entry: MemoryEntry): void {
    fs.mkdirSync(this.workspaceDir, { recursive: true });
    const row = { ...entry, body: entry.text };
    fs.appendFileSync(path.join(this.workspaceDir, 'events.jsonl'), JSON.stringify(row) + '\n');
  }

  private entries(): MemoryEntry[] {
    const entries = new Map<string, MemoryEntry>();
    for (const event of readRows<V3Event>(path.join(this.workspaceDir, 'events.jsonl'))) {
      if (typeof event.id !== 'string' || typeof event.source !== 'string') continue;
      entries.set('event:' + event.id, {
        id: event.id,
        at: event.at ?? new Date(0).toISOString(),
        source: event.source,
        text: typeof event.text === 'string' ? event.text : eventText(event),
        meta: event.meta,
      });
    }
    for (const row of readRows<TraceRecord>(path.join(this.workspaceDir, 'traces.jsonl'))) {
      if (typeof row.runId !== 'string' || typeof row.at !== 'string') continue;
      // Keep the searchable trace separate from the original event's text.
      entries.set('trace:' + row.runId, {
        id: 'trace:' + row.runId,
        at: row.at,
        source: 'trace',
        text: [row.status, JSON.stringify(row.trace)].filter(Boolean).join(' '),
        meta: { runId: row.runId, eventId: row.event?.id, status: row.status },
      });
    }
    return [...entries.values()];
  }

  search(query: string, limit = 8): MemoryHit[] {
    const terms = [...new Set(tokenize(query))];
    if (limit <= 0 || terms.length === 0) return [];
    const documents = this.entries().map((entry) => {
      const words = tokenize(entry.text);
      const frequencies = new Map<string, number>();
      for (const word of words) frequencies.set(word, (frequencies.get(word) ?? 0) + 1);
      return { entry, length: words.length, frequencies };
    });
    if (!documents.length) return [];

    const averageLength = documents.reduce((sum, doc) => sum + doc.length, 0) / documents.length || 1;
    const weights = terms.map((term) => {
      const count = documents.filter((doc) => doc.frequencies.has(term)).length;
      return Math.log1p((documents.length - count + 0.5) / (count + 0.5));
    });
    const now = Date.now();
    const hits: MemoryHit[] = [];
    for (const { entry, length, frequencies } of documents) {
      const normalization = 1.2 * (0.25 + 0.75 * length / averageLength);
      const relevance = terms.reduce((score, term, index) => {
        const count = frequencies.get(term) ?? 0;
        return score + weights[index] * (count * 2.2) / (count + normalization);
      }, 0);
      if (relevance === 0) continue;
      const age = Math.max(0, now - timestamp(entry.at));
      const boost = 1 + 0.5 * Math.exp(-age / (30 * DAY_MS));
      hits.push({ ...entry, score: relevance * boost });
    }
    return hits.sort((a, b) => b.score - a.score || timestamp(b.at) - timestamp(a.at)).slice(0, limit);
  }

  recent(limit = 15): MemoryEntry[] {
    if (limit <= 0) return [];
    return this.entries().sort((a, b) => timestamp(b.at) - timestamp(a.at)).slice(0, limit);
  }

  size(): number {
    return this.entries().length;
  }
}
