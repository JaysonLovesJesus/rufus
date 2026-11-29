import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { TranscribeModel } from 'transcribe-cpp';
import { ClaudeCliProvider } from '../providers/claude';
import type { ModelProvider } from '../types';

const execFileAsync = promisify(execFile);

/** Default sound-alike corrections for Parakeet STT on the owner's recurring names and tools. */
const DEFAULT_VOICE_VOCAB: Array<[RegExp, string]> = [
  [/\bD3\s*code\b/gi, 'T3 Code'],
  [/\bT3\s*code\b/g, 'T3 Code'],
  [/\b(?:cocovo|cocobro|cokoro|kokovo)\b/gi, 'Kokoro'],
  [/\btoon\s*twist\b/gi, 'TuneTwist'],
  [/\btune\s*twist\b/gi, 'TuneTwist'],
  [/\bjasonhpiano\b/gi, 'example-handle'],
  [/\bJason\s+H\.?\s+Piano\b/gi, 'Jayson H Piano'],
  [/\bJ\s*Bots?\b/gi, 'JBots'],
  [/\bclaud\b/gi, 'Claude'],
  [/\bHeartland\b/g, 'Hartland'],
];

/** Applies built-in + optional `<workspaceDir>/voice-vocab.json` (Record<string, string>) name corrections to a raw transcript. */
export function applyVoiceVocabulary(text: string, workspaceDir = path.join(os.homedir(), '.rufus-v2')): string {
  let out = text;
  for (const [pattern, replacement] of DEFAULT_VOICE_VOCAB) {
    out = out.replace(pattern, replacement);
  }
  const customPath = path.join(workspaceDir, 'voice-vocab.json');
  if (existsSync(customPath)) {
    try {
      const custom = JSON.parse(readFileSync(customPath, 'utf8')) as Record<string, string>;
      for (const [wrong, right] of Object.entries(custom)) {
        if (!wrong.trim() || typeof right !== 'string') continue;
        const escaped = wrong.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        out = out.replace(new RegExp(`\\b${escaped}\\b`, 'gi'), right);
      }
    } catch {
      /* ignore invalid custom vocab */
    }
  }
  return out;
}

const BASE_GLOSSARY = [
  'Jayson',
  'Jayson H Piano',
  'example-handle',
  'Rufus',
  'T3 Code',
  'Kokoro',
  'Parakeet',
  'TuneTwist',
  'JBots',
  'Claude',
  'Hartland',
  'Google Keep',
  'Bible with a Friend',
  'BWAF',
  'Beeper',
  'Phillip',
  'Screen Time',
  'fundraiser',
  'the trip',
];

/** Builds a deduplicated glossary of the owner's names, projects, and tools from the workspace. */
export function loadVoiceGlossary(workspaceDir = path.join(os.homedir(), '.rufus-v2')): string[] {
  const terms = new Set<string>(BASE_GLOSSARY);
  try {
    const projDir = path.join(workspaceDir, 'projects');
    if (existsSync(projDir)) {
      for (const f of readdirSync(projDir)) {
        if (f.endsWith('.md') && !f.startsWith('.')) terms.add(f.replace(/\.md$/, ''));
      }
    }
  } catch {
    /* ignore */
  }
  try {
    const pcPath = path.join(workspaceDir, 'personal-contacts.json');
    if (existsSync(pcPath)) {
      const arr = JSON.parse(readFileSync(pcPath, 'utf8')) as unknown;
      if (Array.isArray(arr)) for (const x of arr) if (typeof x === 'string' && x.trim()) terms.add(x.trim());
    }
  } catch {
    /* ignore */
  }
  try {
    const vocabPath = path.join(workspaceDir, 'voice-vocab.json');
    if (existsSync(vocabPath)) {
      const obj = JSON.parse(readFileSync(vocabPath, 'utf8')) as Record<string, string>;
      for (const v of Object.values(obj)) if (typeof v === 'string' && v.trim()) terms.add(v.trim());
    }
  } catch {
    /* ignore */
  }
  return [...terms];
}

const CHATTY_PREFIX_RE = /^(?:here(?:'s| is) the (?:cleaned|corrected)|corrected transcript:|cleaned transcript:|sure[,!:])/i;

/** Safety guard so the cleanup LLM can never summarize, answer, truncate, or add commentary. */
export function isSafeTranscriptCleanup(raw: string, cleaned: string): boolean {
  const r = raw.trim();
  const c = cleaned.trim();
  if (!c) return false;
  if (CHATTY_PREFIX_RE.test(c)) return false;
  if (r.length >= 20 && (c.length < r.length * 0.65 || c.length > r.length * 1.45)) return false;
  return true;
}

const STT_CLEANUP_SYSTEM = [
  'You clean up raw speech-to-text (ASR) transcripts.',
  'Fix ONLY obvious phonetic mishearings, proper-noun spellings, and punctuation using the glossary.',
  'NEVER rephrase, summarize, answer the message, or add/remove ideas.',
  'If a phrase is unclear, leave the original words.',
  'Output ONLY the cleaned transcript text with no quotes or preamble.',
].join('\n');

/** Cleans a raw Parakeet transcript using Haiku (with deterministic fallback on timeout or drift). */
export async function cleanupTranscript(
  rawText: string,
  opts: { workspaceDir?: string; provider?: ModelProvider; enabled?: boolean } = {},
): Promise<string> {
  const workspaceDir = opts.workspaceDir ?? path.join(os.homedir(), '.rufus-v2');
  const deterministic = applyVoiceVocabulary(rawText, workspaceDir);
  if (opts.enabled === false || /^(0|off|false|no)$/i.test(process.env.RUFUS_STT_CLEANUP ?? '')) return deterministic;
  if (deterministic.trim().length < 3) return deterministic;

  const glossary = loadVoiceGlossary(workspaceDir);
  const ownedProvider = !opts.provider;
  const provider =
    opts.provider ??
    new ClaudeCliProvider({
      model: process.env.RUFUS_STT_CLEANUP_MODEL || 'haiku',
      effort: 'low',
      timeoutMs: 12_000,
      cwd: workspaceDir,
    });
  try {
    const prompt = `Glossary of known names/terms: ${glossary.join(', ')}\n\nRaw transcript:\n${deterministic}`;
    const res = (await provider.complete({ system: STT_CLEANUP_SYSTEM, prompt })).trim().replace(/^["']|["']$/g, '').trim();
    return isSafeTranscriptCleanup(deterministic, res) ? res : deterministic;
  } catch {
    return deterministic;
  } finally {
    if (ownedProvider && provider instanceof ClaudeCliProvider) provider.close();
  }
}

/** Finds an already-downloaded local Parakeet GGUF model (env override, ~/.rufus-v2/models, or ~/.t3/userdata/speech/models). */
export function findParakeetModel(home = os.homedir()): string | undefined {
  const env = process.env.RUFUS_PARAKEET_MODEL || process.env.RUFUS_STT_MODEL;
  if (env && existsSync(env)) return env;
  const dirs = [
    path.join(home, '.rufus-v2', 'models'),
    path.join(home, '.t3', 'userdata', 'speech', 'models'),
  ];
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    const match = readdirSync(dir)
      .filter((f) => /^parakeet.*\.gguf$/i.test(f))
      .sort()[0];
    if (match) return path.join(dir, match);
  }
  return undefined;
}

/** Decodes any audio file (.ogg, .m4a, .webm, .wav, .mp3) to 16 kHz mono Float32 PCM using ffmpeg. */
export async function decodeToFloat32Pcm(audioPath: string, ffmpegPath = process.env.RUFUS_FFMPEG || 'ffmpeg'): Promise<Float32Array> {
  const bin = existsSync('/opt/homebrew/bin/ffmpeg') && ffmpegPath === 'ffmpeg' ? '/opt/homebrew/bin/ffmpeg' : ffmpegPath;
  const { stdout } = await execFileAsync(
    bin,
    ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', audioPath, '-ar', '16000', '-ac', '1', '-f', 'f32le', '-acodec', 'pcm_f32le', 'pipe:1'],
    { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024, timeout: 120_000 },
  );
  const aligned = new Uint8Array(stdout.byteLength);
  aligned.set(stdout);
  return new Float32Array(aligned.buffer, aligned.byteOffset, Math.floor(aligned.byteLength / 4));
}

/** Chunk size (45s at 16 kHz) so long voice memos transcribe cleanly without overflowing Parakeet's encoder window. */
const CHUNK_SAMPLES = 45 * 16_000;

/** Transcribes one audio file locally with Parakeet via transcribe.cpp (Metal on Apple Silicon), auto-chunking long audio. */
export async function transcribeWithParakeet(
  audioPath: string,
  modelPath = findParakeetModel(),
  opts: { cleanup?: boolean; workspaceDir?: string } = {},
): Promise<{ text: string; durationMs: number; modelPath: string }> {
  if (!modelPath) throw new Error('No local Parakeet .gguf model found (set RUFUS_PARAKEET_MODEL or download to ~/.t3/userdata/speech/models/)');
  const started = Date.now();
  const pcm = await decodeToFloat32Pcm(audioPath);
  if (!pcm.length) return { text: '', durationMs: Date.now() - started, modelPath };
  const model = await TranscribeModel.load(modelPath);
  try {
    const parts: string[] = [];
    for (let offset = 0; offset < pcm.length; offset += CHUNK_SAMPLES) {
      const slice = offset === 0 && pcm.length <= CHUNK_SAMPLES ? pcm : pcm.subarray(offset, Math.min(pcm.length, offset + CHUNK_SAMPLES));
      const res = await model.transcribe(slice);
      const chunk = (res.text ?? '').replace(/\s+/g, ' ').trim();
      if (chunk) parts.push(chunk);
    }
    const rawText = parts.join(' ').replace(/\s+/g, ' ').trim();
    const text = await cleanupTranscript(rawText, {
      ...(opts.workspaceDir ? { workspaceDir: opts.workspaceDir } : {}),
      ...(opts.cleanup !== undefined ? { enabled: opts.cleanup } : {}),
    });
    return { text, durationMs: Date.now() - started, modelPath };
  } finally {
    model.dispose();
  }
}

// CLI entrypoint: `tsx src/voice/parakeet.ts <audio-file>` prints plain transcript to stdout.
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const audioFile = process.argv[2];
  if (!audioFile) {
    console.error('Usage: parakeet.ts <audio-file>');
    process.exit(2);
  }
  transcribeWithParakeet(audioFile)
    .then(({ text }) => {
      process.stdout.write(`${text}\n`);
    })
    .catch((err: unknown) => {
      console.error(`parakeet transcribe failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
