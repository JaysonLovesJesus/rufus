import { expect, test } from 'vitest';
import {
  acceptProposal, stageProposal, verifyProposal,
  type LearningRequest, type StagedProposal,
} from './learning.js';

const correction = {
  kind: 'owner-correction',
  capability: 'calendar.remind',
  instruction: 'Give me ten minutes of lead time for calendar reminders.',
} satisfies LearningRequest;
const simplification = {
  ...correction,
  kind: 'simplification',
  instruction: 'Use a single lead-time constant while preserving reminders.',
} satisfies LearningRequest;

const reality = [
  { eventAt: '2026-11-30T10:00:00Z', expectedReminderAt: '2026-11-30T09:50:00Z' },
  { eventAt: '2026-12-01T00:05:00Z', expectedReminderAt: '2026-11-30T23:55:00Z' },
];
const source = 'export const reminderLeadMinutes: number = 10;';

const verifiers = {
  check(proposal: StagedProposal) {
    return proposal.changes.length === 1 &&
      proposal.changes[0].path === 'calendar/reminder.ts' &&
      /^export const reminderLeadMinutes: number = \d+;$/.test(proposal.changes[0].source);
  },
  verifyRecordedReality(proposal: StagedProposal, events: typeof reality) {
    const minutes = Number(/= (\d+);$/.exec(proposal.changes[0].source)?.[1]);
    return events.length > 0 && events.every(({ eventAt, expectedReminderAt }) =>
      Date.parse(eventAt) - minutes * 60_000 === Date.parse(expectedReminderAt),
    );
  },
};

test.each([correction, simplification])('$kind stages and separately verifies and accepts source text', async (request) => {
  const generated = [{ path: 'calendar/reminder.ts', source }];
  const proposal = await stageProposal(request, async (intent) => {
    expect(intent).toEqual(request);
    return generated;
  });
  generated[0].source = 'export const reminderLeadMinutes: number = 30;';
  expect(proposal.changes[0].source).toBe(source);

  let checked: StagedProposal | undefined;
  const verification = await verifyProposal(proposal, reality, {
    check(exact) {
      checked = exact;
      return verifiers.check(exact);
    },
    verifyRecordedReality(exact, events) {
      expect(exact).toBe(checked);
      expect(Object.isFrozen(exact.changes[0])).toBe(true);
      return verifiers.verifyRecordedReality(exact, events);
    },
  });
  expect(verification.passed).toBe(true);
  expect(acceptProposal(proposal, verification)).toEqual(proposal);

  const changed = await stageProposal(request, () => generated);
  expect(() => acceptProposal(changed, verification)).toThrow(/exact proposal/);
  expect(() => acceptProposal(changed, { ...verification })).toThrow(/exact proposal/);
  expect(() => acceptProposal(proposal, { passed: true, proposal })).toThrow(/exact proposal/);
  await expect(verifyProposal({ ...changed, digest: proposal.digest }, reality, verifiers))
    .rejects.toThrow(/digest/);
});

test('neither malformed source nor a regression against recorded events can be accepted', async () => {
  const malformed = await stageProposal(correction, () => [{
    path: 'calendar/reminder.ts',
    source: 'throw new Error("This proposed source must remain inert");',
  }]);
  const checkFailure = await verifyProposal(malformed, reality, {
    check: verifiers.check,
    verifyRecordedReality() {
      throw new Error('Recorded-reality gate should not run after a failed check');
    },
  });
  expect(checkFailure).toEqual({ passed: false, gate: 'check' });
  expect(() => acceptProposal(malformed, checkFailure)).toThrow(/verification/);

  const regression = await stageProposal(simplification, () => [{
    path: 'calendar/reminder.ts',
    source: 'export const reminderLeadMinutes: number = 5;',
  }]);
  const realityFailure = await verifyProposal(regression, reality, verifiers);
  expect(realityFailure).toEqual({ passed: false, gate: 'recorded-reality' });
  expect(() => acceptProposal(regression, realityFailure)).toThrow(/verification/);
});
