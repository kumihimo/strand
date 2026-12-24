import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import type { ListedBead } from '../src/core/bd.ts';
import { readBinding, writeBinding } from '../src/core/binding.ts';
import { deleteBead } from '../src/core/bead-actions.ts';
import { tmpDir } from './fixtures/tmp.ts';

function bead(id: string, o: Partial<ListedBead> = {}): ListedBead {
  return { id, title: id, status: 'open', priority: 2, issue_type: 'task', labels: [], dependencies: [], ...o };
}

function setup(rows: ListedBead[]) {
  const deleted: string[] = [];
  const beads = {
    listAll: async () => rows.filter((r) => !deleted.includes(r.id)),
    delete: async (id: string) => void deleted.push(id),
  };
  const trackerDir = tmpDir('strand-delete-');
  const c = { beads, config: { trackerDir } } as never;
  return { c, deleted, trackerDir, done: () => rmSync(trackerDir, { recursive: true, force: true }) };
}

const live = { hasLiveTerminal: false };

test('deleteBead deletes a Backlog bead that nothing points at, and bd no longer lists it', async () => {
  const x = setup([bead('t-1'), bead('t-2')]);
  try {
    assert.deepEqual(await deleteBead(x.c, 't-1', live), { unbound: 0, failed: 0 });
    assert.deepEqual(x.deleted, ['t-1']);
    const left = await (x.c as { beads: { listAll: () => Promise<ListedBead[]> } }).beads.listAll();
    assert.deepEqual(left.map((b) => b.id), ['t-2']);
  } finally {
    x.done();
  }
});

test('deleteBead refuses a bead with a branch or a PR, at any stage, and keeps it', async () => {
  const x = setup([
    bead('t-br', { labels: ['branch:kmg/x'] }),
    bead('t-done', { status: 'closed', labels: ['branch:kmg/y'] }),
    bead('t-pr', { labels: ['pr:o/r#4'] }),
  ]);
  try {
    await assert.rejects(deleteBead(x.c, 't-br', live), { name: 'ActionError', code: 'refused', message: 'It has a branch, so it cannot be deleted.' });
    await assert.rejects(deleteBead(x.c, 't-done', live), { code: 'refused', message: 'It has a branch, so it cannot be deleted.' });
    await assert.rejects(deleteBead(x.c, 't-pr', live), { code: 'refused', message: 'It has a PR, so it cannot be deleted.' });
    assert.deepEqual(x.deleted, []);
  } finally {
    x.done();
  }
});

test('deleteBead refuses a bead with a live terminal', async () => {
  const x = setup([bead('t-1')]);
  try {
    await assert.rejects(deleteBead(x.c, 't-1', { hasLiveTerminal: true }), { code: 'refused', message: 'Stop the session first.' });
    assert.deepEqual(x.deleted, []);
  } finally {
    x.done();
  }
});

test('deleteBead refuses a bead with children, by parent field or parent-child dependency, and keeps them all', async () => {
  const x = setup([
    bead('t-e'),
    bead('t-c1', { parent: 't-e' }),
    bead('t-c2', { dependencies: [{ issue_id: 't-c2', depends_on_id: 't-e', type: 'parent-child' }] }),
  ]);
  try {
    await assert.rejects(deleteBead(x.c, 't-e', live), { code: 'refused', message: '2 beads are under it. Move them to another epic first, closed ones too.' });
    assert.deepEqual(x.deleted, []);
  } finally {
    x.done();
  }
});

test('deleteBead takes no epic and no milestone: those go through deleteContainer', async () => {
  const x = setup([bead('t-e', { issue_type: 'epic' }), bead('t-m', { issue_type: 'milestone' })]);
  for (const id of ['t-e', 't-m']) await assert.rejects(deleteBead(x.c, id, live), { code: 'refused' });
  assert.deepEqual(x.deleted, []);
  x.done();
});

test('deleteBead refuses a bead another bead depends on', async () => {
  const x = setup([bead('t-a'), bead('t-b', { dependencies: [{ issue_id: 't-b', depends_on_id: 't-a', type: 'blocks' }] })]);
  try {
    await assert.rejects(deleteBead(x.c, 't-a', live), { code: 'refused', message: '1 bead waits for it. Remove that link first.' });
    assert.deepEqual(x.deleted, []);
    // The bead that depends on another can go: the link goes with it.
    await deleteBead(x.c, 't-b', live);
    assert.deepEqual(x.deleted, ['t-b']);
  } finally {
    x.done();
  }
});

test('deleteBead clears every binding that names the bead, and keeps the rest', async () => {
  const x = setup([bead('t-1'), bead('t-2')]);
  try {
    writeBinding(x.trackerDir, 'a', { bead: 't-1', lastStage: 'specify', appTitle: 'keep' });
    writeBinding(x.trackerDir, 'b', { bead: 't-2' });
    assert.deepEqual(await deleteBead(x.c, 't-1', live), { unbound: 1, failed: 0 });
    assert.deepEqual(readBinding(x.trackerDir, 'a'), { appTitle: 'keep' });
    assert.equal(readBinding(x.trackerDir, 'b').bead, 't-2');
  } finally {
    x.done();
  }
});

test('deleteBead: an unknown bead is not found, and nothing is deleted', async () => {
  const x = setup([bead('t-1')]);
  try {
    await assert.rejects(deleteBead(x.c, 't-nope', live), { code: 'not-found', message: 'Bead t-nope was not found. It may be deleted, or the id is wrong.' });
    assert.deepEqual(x.deleted, []);
  } finally {
    x.done();
  }
});
