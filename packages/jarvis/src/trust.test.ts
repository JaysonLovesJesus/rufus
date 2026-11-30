import { expect, test } from 'vitest';
import { digestBehaviorCode, resolveTrust, setTrust, type TrustGrants } from './trust.js';

test('trust is capability-specific and expires when a dependency changes', () => {
  const sender = 'export const send = (message: string) => transport.deliver(message);';
  const policy = 'export const allowedDomain = "example.org";';
  const original = digestBehaviorCode({ 'sender.ts': sender, 'policy.ts': policy });
  const current = digestBehaviorCode({
    'sender.ts': sender,
    'policy.ts': 'export const allowedDomain = "example.net";',
  });
  const empty: TrustGrants = new Map();
  const granted = setTrust(setTrust(empty, 'email.send', 'act', original), 'email.draft', 'ask', original);

  expect(digestBehaviorCode({ 'policy.ts': policy, 'sender.ts': sender })).toBe(original);
  expect(resolveTrust(empty, 'email.send', original)).toBe('suggest');
  expect(resolveTrust(granted, 'email.send', original)).toBe('act');
  expect(resolveTrust(granted, 'email.send', current)).toBe('suggest');
  expect(resolveTrust(granted, 'email.draft', original)).toBe('ask');
  expect(resolveTrust(granted, 'calendar.edit', original)).toBe('suggest');
  expect(resolveTrust(setTrust(granted, 'email.send', 'suggest', original), 'email.send', original))
    .toBe('suggest');
  expect(resolveTrust(granted, 'email.send', original)).toBe('act');
});
