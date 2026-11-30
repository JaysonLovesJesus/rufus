import { describe, expect, it } from 'vitest';
import { addGap, briefFor, rootGap, resolveGap, type Decision } from './mind.ts';
import { openIntake } from './intake.ts';

describe('targeted context', () => {
  it('passes the matching branch and past corrections for its leaf', () => {
    const tree = [structuredClone(rootGap)];
    const project = addGap(tree, 'root', 'Ship Rufus', 'Building the mind', 'Owner requested V4');
    const leaf = addGap(tree, project.id, 'Finish browser replay', 'Missing context tests', 'Replay failed');
    addGap(tree, 'root', 'Plan travel', 'Pick flights', 'Owner wants to travel');
    const observation = { app: 'Terminal', title: 'Browser replay' };
    const guess = { doing: 'Editing', matters: 'Replay', jarvis: 'Wait' };
    const history: Decision[] = [
      { at: '01', observation, guess, gapId: leaf.id, correction: 'Running tests' },
      { at: '02', observation, guess, gapId: project.id, correction: 'Unrelated' },
    ];
    const { gapId, brief } = briefFor(observation, tree, history);
    expect(gapId).toBe(leaf.id);
    expect(brief.branch.map(gap => gap.want)).toEqual([rootGap.want, project.want, leaf.want]);
    expect(brief.recent).toEqual([{ guess, correction: 'Running tests' }]);
    resolveGap(tree, project.id, 'pruned', 'Project canceled');
    expect(briefFor(observation, tree, history).gapId).toBeUndefined();
  });
});

it('accepts authenticated observations and strips URL query and fragment', async () => {
  const token = 'test-token-123456789abcdef';
  const intake = await openIntake(0, token);
  try {
    const url = `http://127.0.0.1:${intake.port}/observation`;
    const body = JSON.stringify({ app: 'Android', title: 'Calendar', url: 'https://example.test/events?secret=x#fragment' });
    expect((await fetch(url, { method: 'POST', body })).status).toBe(401);
    expect(await intake.observe()).toBeNull();
    expect((await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body })).status).toBe(202);
    expect(await intake.observe()).toMatchObject({ app: 'Android', title: 'Calendar', url: 'https://example.test/events' });
  } finally {
    intake.close();
  }
});
