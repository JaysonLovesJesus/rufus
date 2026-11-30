import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { createSources } from './sources.ts';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

test('Beeper continues using the newest cursor and emits only incoming message metadata', async () => {
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({
      items: [{ sortKey: '1', text: 'private text' }], newestCursor: '1',
    }))
    .mockResolvedValueOnce(Response.json({
      items: [{ sortKey: '1' }, { sortKey: '2', isSender: true }, { sortKey: '3', isHidden: true },
        { sortKey: '4', text: 'private text' }, { sortKey: '4' }],
      newestCursor: '4',
    }))
    .mockResolvedValueOnce(Response.json({ items: [] }));
  vi.stubGlobal('fetch', request);
  const [source] = createSources({ beeper: { token: 'fixture-token', chatIds: ['chat/id'] } });
  const { signal } = new AbortController();
  const first = await source.poll(null, signal);
  const second = await source.poll(JSON.parse(JSON.stringify(first.cursor)), signal);
  expect(String(request.mock.calls[0][0])).toBe('http://127.0.0.1:23373/v1/chats/chat%2Fid/messages');
  expect(request.mock.calls[0][1]).toMatchObject({
    redirect: 'error', headers: { Authorization: 'Bearer fixture-token' },
  });
  expect(String(request.mock.calls[1][0])).toContain('?cursor=1&direction=after');
  expect(second).toEqual({
    cursor: { key: '4' }, observations: [{ app: 'Beeper', title: 'Incoming message in a selected chat' }],
  });
  expect(await source.poll(second.cursor, signal)).toEqual({ cursor: second.cursor, observations: [] });
});

test('file roots track bounded direct document changes with a serializable cursor', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'jarvis-source-'));
  try {
    await mkdir(join(root, 'sub'));
    await writeFile(join(root, 'existing.md'), 'original');
    const [source] = createSources({ fileRoots: [root] });
    const { signal } = new AbortController();
    const baseline = await source.poll(undefined, signal);
    expect(baseline.observations).toEqual([]);
    await writeFile(join(root, 'existing.md'), 'changed');
    await writeFile(join(root, '.hidden.md'), 'hidden');
    await writeFile(join(root, 'sub', 'nested.txt'), 'nested');
    await symlink(join(root, 'existing.md'), join(root, 'link.txt'));
    await Promise.all(Array.from({ length: 33 }, (_, index) => writeFile(join(root, `new-${index}.txt`), 'new')));
    const first = await source.poll(baseline.cursor, signal);
    const second = await source.poll(JSON.parse(JSON.stringify(first.cursor)), signal);
    expect(first.observations).toHaveLength(32);
    expect(second.observations).toHaveLength(2);
    expect(await source.poll(second.cursor, signal)).toEqual({ cursor: second.cursor, observations: [] });
    expect(JSON.stringify(second)).not.toContain('existing.md');
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('selected document names and excerpts require independent opt-ins', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'jarvis-source-'));
  try {
    const { signal } = new AbortController();
    const sources = [
      createSources({ fileRoots: [root] })[0],
      createSources({ fileRoots: [root], includeFileNames: true })[0],
      createSources({ fileRoots: [root], includeFileContents: true })[0],
    ];
    const baselines = await Promise.all(sources.map(source => source.poll(null, signal)));
    const contents = 'excerpt\n' + 'a'.repeat(2039) + '🍏private tail';
    await writeFile(join(root, 'private.md'), contents);
    await writeFile(join(root, 'binary.txt'), Buffer.from([0xff, 0xfe]));
    await writeFile(join(root, 'unsupported.pdf'), 'private PDF');
    const outside = join(root, '.outside.txt');
    await writeFile(outside, 'private linked file');
    await link(outside, join(root, 'hardlink.txt'));
    await symlink(outside, join(root, 'symlink.txt'));
    const results = await Promise.all(sources.map((source, index) => source.poll(baselines[index].cursor, signal)));

    const size = `${Buffer.byteLength(contents)} bytes`;
    expect(results[0].observations).toContainEqual({ app: 'Files', title: 'Updated MD file', detail: size });
    expect(results[1].observations).toContainEqual({ app: 'Files', title: 'Updated MD file', detail: `private.md\n${size}` });
    expect(results[2].observations).toContainEqual({
      app: 'Files', title: 'Updated MD file', detail: `${size}\nexcerpt ${'a'.repeat(2039)}`,
    });
    expect(results[2].observations).toHaveLength(4);
    expect(JSON.stringify(results[2])).not.toMatch(/private|binary\.txt|unsupported\.pdf|symlink/);
    expect(JSON.stringify(results[1].cursor)).not.toContain('private.md');
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

const visit = {
  last: 2,
  title: 'A page\n' + 'x'.repeat(300),
  url: 'https://user:password@example.com/projects/one?token=secret#fragment',
};
const detailedVisit = {
  url: 'https://example.com/projects/one',
  detail: 'A page ' + 'x'.repeat(249),
};

test('Yab opts into bounded history details and rejects symlink history files', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'jarvis-source-'));
  try {
    const { signal } = new AbortController();
    const history = join(root, 'history.json');
    await writeFile(history, JSON.stringify({ items: [visit, { last: 3, url: 'file:///private.txt' }] }));
    const [basic] = createSources({ yabHistory: history });
    const [detailed] = createSources({ yabHistory: history, includeBrowserDetails: true });
    expect(await detailed.poll(null, signal)).toEqual({ cursor: 3, observations: [] });
    expect((await basic.poll(1, signal)).observations).toEqual([
      { app: 'Yab', title: 'Recently visited site', url: 'https://example.com' },
    ]);
    expect((await detailed.poll(1, signal)).observations).toEqual([
      { app: 'Yab', title: 'Recently visited site', ...detailedVisit },
    ]);
    const alias = join(root, 'alias.json');
    await symlink(history, alias);
    const [linked] = createSources({ yabHistory: alias });
    await expect(linked.poll(1, signal)).rejects.toThrow('regular JSON file');
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});

test('Ardia emits opt-in history details and retains pagination', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'jarvis-source-'));
  try {
    const fixture = JSON.stringify({ items: [visit, { url: 'malformed' }], nextOffset: 2 });
    await writeFile(join(root, 'ardia'), `#!/bin/sh\nprintf '%s' '${fixture}'\n`, { mode: 0o700 });
    vi.stubEnv('PATH', root);
    const { signal } = new AbortController();
    const [basic] = createSources({ ardia: {} });
    const [detailed] = createSources({ ardia: {}, includeBrowserDetails: true });
    const cursor = { since: 1, until: 10 };
    expect(await basic.poll(cursor, signal)).toEqual({
      cursor: { ...cursor, offset: 2 },
      observations: [{ app: 'Ardia', title: 'example.com', url: 'https://example.com' }],
    });
    expect((await detailed.poll(cursor, signal)).observations).toEqual([
      { app: 'Ardia', title: 'example.com', ...detailedVisit },
    ]);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
});
