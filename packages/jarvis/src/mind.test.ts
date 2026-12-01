import { describe, expect, it } from 'vitest';
import { briefFor, type Decision } from './mind.ts';
import { addBranch, removeBranch, type Branch } from './tree.ts';
import { openIntake } from './intake.ts';

describe('targeted context', () => {
  it("uses the matching branch and everything above it, and connects decisions to the owner's closest branch", () => {
    const tree: Branch[] = [];
    const project = addBranch(tree, null, 'Ship Rufus', 'owner', 'I want to ship Rufus');
    const browser = addBranch(tree, project.id, 'Browser works', 'owner', 'The browser has to work');
    const replay = addBranch(tree, browser.id, 'Finish browser replay', 'rufus', 'Replay catches mistakes');
    addBranch(tree, null, 'Plan travel', 'owner', 'I want to travel');
    const observation = { app: 'Terminal', title: 'Browser replay' };
    const guess = { doing: 'Editing', matters: 'Replay', jarvis: 'Wait' };
    const history: Decision[] = [
      { at: '01', observation, guess, gapId: browser.id, correction: 'Running tests' },
      { at: '02', observation, guess, gapId: project.id, correction: 'Unrelated' },
    ];
    const { gapId, brief } = briefFor(observation, tree, history);
    expect(gapId).toBe(browser.id);
    expect(brief.branch.map(branch => branch.want)).toEqual([project.want, browser.want, replay.want]);
    expect(brief.recent).toEqual([{ guess, correction: 'Running tests' }]);
    removeBranch(tree, project.id);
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
