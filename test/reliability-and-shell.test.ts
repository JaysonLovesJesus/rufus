import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Bouncer } from '../src/bouncer/bouncer';
import { genericEvent } from '../src/events/ingest';
import { WatchStore } from '../src/events/watches';
import { needsNextMove } from '../src/gaps/store';
import { FallbackProvider } from '../src/providers/fallback';
import { ApprovalStore } from '../src/scripts/approvals';
import { registerBuiltins } from '../src/scripts/builtins';
import { passGate } from '../src/scripts/gate';
import { ToolRegistry } from '../src/scripts/registry';
import { isReadOnlyShellCommand } from '../src/scripts/shell-safety';
import { verifySpokenReply } from '../src/speaker/speaker';
import type { ModelProvider, ToolManifest } from '../src/types';
import { applyVoiceVocabulary, cleanupTranscript, isSafeTranscriptCleanup } from '../src/voice/parakeet';

const SHELL_MANIFEST: ToolManifest = {
  id: 'shell.run',
  version: 1,
  description: 'Runs a shell command',
  whenToUse: ['Inspect or run a command'],
  effect: 'write',
  requiresApproval: true,
  inputSchema: {
    type: 'object',
    properties: { command: { type: 'string' }, cwd: { type: 'string' } },
    required: ['command'],
  },
};

describe('Read-only shell safety & Trust Gate', () => {
  it('allows provably read-only commands and strictly rejects writes, redirects, and subshells', () => {
    const allowed = [
      'ls -la /tmp',
      'ffprobe -v error -show_entries format=duration video.mp4',
      'git status',
      'git -C /repo log -5 --oneline',
      'cat notes.md | head -n 20',
      'rg "pattern" src/ | wc -l',
      'stat file.mp4 && file file.mp4',
      'find src -name "*.ts" | sort',
    ];
    for (const cmd of allowed) {
      expect(isReadOnlyShellCommand(cmd), `expected read-only: ${cmd}`).toBe(true);
    }

    const blocked = [
      'rm -rf /tmp/foo',
      'echo hi > out.txt',
      'cat a >> b',
      'ls $(whoami)',
      'ls `id`',
      'ls; rm foo',
      'find . -name "*.tmp" -delete',
      'sed -i "" "s/a/b/" file.txt',
      'git push origin main',
      'osascript -e "tell application \\"Finder\\" to activate"',
      'env',
      'curl -X POST https://example.com',
      'ls || rm foo',
      'ls &',
    ];
    for (const cmd of blocked) {
      expect(isReadOnlyShellCommand(cmd), `expected blocked: ${cmd}`).toBe(false);
    }
  });

  it('auto-runs read-only shell.run at act_quietly while keeping mutating shell.run at draft (and respecting neverAllow)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rufus-shell-gate-'));
    try {
      const approvals = new ApprovalStore(dir);
      const now = new Date('2026-11-27T20:00:00Z');

      const ro = await passGate({ manifest: SHELL_MANIFEST, input: { command: 'ffprobe -v error clip.mp4' }, approvals, now });
      expect(ro.run).toBe(true);
      if (ro.run) expect(ro.level).toBe('act_quietly');

      const rw = await passGate({ manifest: SHELL_MANIFEST, input: { command: 'rm clip.mp4' }, approvals, now });
      expect(rw.run).toBe(false);
      if (!rw.run) expect(rw.receipt.status).toBe('pending_approval');

      await fs.writeFile(path.join(dir, 'trust.json'), JSON.stringify({ levels: {}, neverAllow: ['shell.run'] }), 'utf8');
      const blocked = await passGate({ manifest: SHELL_MANIFEST, input: { command: 'ls -la' }, approvals, now });
      expect(blocked.run).toBe(false);
      if (!blocked.run) expect(blocked.level).toBe('never');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Approval hijacking guard, ambient screen/focus rule, and watch deduplication', () => {
  it('blocks ambiguous or cross-gap approvals.approve and allows matching gap + explicit approvalId', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rufus-appr-guard-'));
    try {
      const now = new Date('2026-11-27T20:00:00Z');
      const approvals = new ApprovalStore(dir);
      const registry = new ToolRegistry({ toolsDir: path.join(dir, 'tools') });
      const ran: string[] = [];

      await registry.registerInline(
        {
          id: 'demo.act',
          version: 1,
          description: 'Demo action',
          whenToUse: ['test'],
          effect: 'write',
          requiresApproval: true,
          inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
        },
        async (inp) => {
          ran.push(String(inp.tag));
          return { ok: true, summary: `ran ${inp.tag}`, changes: [`ran:${inp.tag}`] };
        },
      );

      await registerBuiltins({
        registry,
        approvals,
        speakerProvider: { name: 'fake', complete: async () => 'ok' },
        sink: { send: async () => undefined },
        getWakeReceipts: () => [],
        getWakeContext: () => ({
          trigger: genericEvent({ id: 'ev_yes', source: 'message', kind: 'owner_direct', actor: 'owner', text: 'yes', timestamp: now.toISOString() }),
        }),
        onSent: () => undefined,
        onSleep: () => undefined,
      });

      const aFinder = await approvals.enqueue('demo.act', { tag: 'finder' }, now, 'gap_senses');
      const aLesson = await approvals.enqueue('demo.act', { tag: 'lesson4' }, now, 'gap_lessons');

      // 1. Omitting approvalId when >1 approvals are pending must be refused
      const ambig = await registry.call('approvals.approve', {}, { workspaceDir: dir, now, gapId: 'gap_lessons' });
      expect(ambig.status).toBe('failed');
      expect(ambig.error).toBe('ambiguous pending approval');
      expect(ran).toEqual([]);

      // 2. Approving aFinder while serving gap_lessons must be refused
      const cross = await registry.call('approvals.approve', { approvalId: aFinder.id }, { workspaceDir: dir, now, gapId: 'gap_lessons' });
      expect(cross.status).toBe('failed');
      expect(cross.error).toBe('approval gap mismatch');
      expect(ran).toEqual([]);

      // 3. Matching gap + explicit approvalId succeeds
      const ok = await registry.call('approvals.approve', { approvalId: aLesson.id }, { workspaceDir: dir, now, gapId: 'gap_lessons' });
      expect(ok.status).toBe('ok');
      expect(ran).toEqual(['lesson4']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('sleeps on ambient screen/focus at $0 via rule and deduplicates per-gap timers', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rufus-noise-guard-'));
    try {
      const bouncer = new Bouncer({ workspaceDir: dir });
      const dec = await bouncer.decide(genericEvent({ source: 'screen', kind: 'focus', text: 'Switched active app to Finder' }));
      expect(dec.label).toBe('SLEEP');
      expect(dec.backend).toBe('rule');

      const watches = new WatchStore(dir);
      const now = new Date('2026-11-27T20:00:00Z');
      await watches.add({ kind: 'timer', label: 'chase 1', gapId: 'gap_a', fireAt: '2026-11-27T21:00:00Z' }, now);
      await watches.add({ kind: 'timer', label: 'chase 2', gapId: 'gap_a', fireAt: '2026-11-27T22:00:00Z' }, now);
      await watches.add({ kind: 'timer', label: 'other gap', gapId: 'gap_b', fireAt: '2026-11-27T21:30:00Z' }, now);

      const active = await watches.active();
      expect(active.map((w) => w.label)).toEqual(['chase 2', 'other gap']);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('sleeps on sense health transitions and personal-contact DMs at $0 via rule', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rufus-personal-dm-'));
    try {
      await fs.writeFile(path.join(dir, 'personal-contacts.json'), JSON.stringify(['Sam', 'Lee']), 'utf8');
      const bouncer = new Bouncer({ workspaceDir: dir });

      const broken = await bouncer.decide(genericEvent({ source: 'system', kind: 'sense_broken', text: 'gmail failed' }));
      expect(broken.label).toBe('SLEEP');
      expect(broken.backend).toBe('rule');

      const recovered = await bouncer.decide(genericEvent({ source: 'system', kind: 'sense_recovered', text: 'gmail recovered' }));
      expect(recovered.label).toBe('SLEEP');
      expect(recovered.backend).toBe('rule');

      const dm = await bouncer.decide(genericEvent({ source: 'message', kind: 'chat', actor: 'Sam 🫶', text: 'Bring a headlamp' }));
      expect(dm.label).toBe('SLEEP');
      expect(dm.backend).toBe('rule');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('does not require next-move watches on unapproved proposed gaps', () => {
    expect(needsNextMove({ status: 'proposed' })).toBe(false);
    expect(needsNextMove({ status: 'open' })).toBe(true);
    expect(needsNextMove({ status: 'waiting' })).toBe(true);
    expect(needsNextMove({ status: 'closed' })).toBe(false);
  });

  it('skips unauthenticated fallback providers on subsequent calls', async () => {
    let brokenCalls = 0;
    const broken: ModelProvider = {
      name: 'gemini-cli',
      complete: async () => {
        brokenCalls++;
        throw new Error('gemini CLI error: Please set an Auth method in settings');
      },
    };
    const local: ModelProvider = {
      name: 'local:gemma',
      complete: async () => 'ok from local',
    };
    const fb = new FallbackProvider({ chain: [broken, local] });
    expect(await fb.complete({ system: 's', prompt: 'p1' })).toBe('ok from local');
    expect(await fb.complete({ system: 's', prompt: 'p2' })).toBe('ok from local');
    expect(brokenCalls).toBe(1);
  });

  it('catches leaked internal message IDs in Speaker and fixes Parakeet vocabulary', () => {
    const fails = verifySpokenReply('The experience layer is in msg 2458.', []);
    expect(fails.some((f) => /internal message number/i.test(f))).toBe(true);
    expect(verifySpokenReply('The experience layer is in your earlier sermon note.', [])).toEqual([]);

    expect(applyVoiceVocabulary('Check D3 code and Cocovo and Toon Twist for jasonhpiano')).toBe(
      'Check T3 Code and Kokoro and TuneTwist for example-handle',
    );
  });

  it('cleans up STT transcripts with a small LLM and falls back cleanly on drift or error', async () => {
    expect(isSafeTranscriptCleanup('Check my Google Keynotes please', 'Check my Google Keep notes please')).toBe(true);
    expect(isSafeTranscriptCleanup('Check my Google Keynotes please', 'Here is the cleaned transcript: Check my Google Keep notes')).toBe(false);
    expect(isSafeTranscriptCleanup('This is a longer voice memo about checking Google Keynotes and Screen Time', 'Too short')).toBe(false);

    const goodProvider: ModelProvider = {
      name: 'mock-haiku',
      complete: async () => 'Check my Google Keep notes and run the Screen Time pull now.',
    };
    const cleaned = await cleanupTranscript('Check my Google Keynotes and run the screen time pool now.', { provider: goodProvider });
    expect(cleaned).toBe('Check my Google Keep notes and run the Screen Time pull now.');

    const chattyProvider: ModelProvider = {
      name: 'mock-bad',
      complete: async () => 'Sure! I can help you check your Google Keep notes right away.',
    };
    const fallback = await cleanupTranscript('Check my Google Keynotes in D3 code', { provider: chattyProvider });
    expect(fallback).toBe('Check my Google Keynotes in T3 Code');
  });

  it('allows sqlite3 -readonly SELECT queries and blocks mutating sqlite3 commands', () => {
    expect(isReadOnlyShellCommand('sqlite3 -readonly ~/Library/Application\\ Support/Knowledge/knowledgeC.db "SELECT ZVALUESTRING FROM ZOBJECT LIMIT 5"')).toBe(true);
    expect(isReadOnlyShellCommand('sqlite3 ~/Library/Application\\ Support/Knowledge/knowledgeC.db "SELECT 1"')).toBe(false);
    expect(isReadOnlyShellCommand('sqlite3 -readonly test.db "DELETE FROM ZOBJECT"')).toBe(false);
  });
});
