import { expect, it, vi } from 'vitest';
import { performAction, type Capability } from './hands.ts';
import { setTrust } from './trust.ts';

it('keeps desktop actions behind the current behavior grant and explicit ask approval', async () => {
  const execute = vi.fn(async () => {});
  const digest = 'a'.repeat(64);
  const capability: Capability = 'yab.open';
  const options = {
    capability, digest, approved: false, argument: 'https://example.test',
    grants: new Map(), signal: new AbortController().signal,
  };
  expect(await performAction(options, execute)).toBe('suggested');
  const grants = setTrust(options.grants, capability, 'ask', digest);
  expect(await performAction({ ...options, grants }, execute)).toBe('awaiting approval');
  expect(await performAction({ ...options, grants, approved: true, digest: 'b'.repeat(64) }, execute)).toBe('suggested');
  expect(execute).not.toHaveBeenCalled();
  expect(await performAction({ ...options, grants, approved: true }, execute)).toBe('performed');
  expect(execute).toHaveBeenCalledWith('yab', ['exec', expect.stringContaining('open("https://example.test/")')], options.signal);
});
