import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import type { ListedBead } from '../src/core/bd.ts';
import { readBinding, writeBinding } from '../src/core/binding.ts';
import { closeWontDo, reopenBead } from '../src/core/bead-actions.ts';
import { tmpDir } from './fixtures/tmp.ts';

function bead(id: string, o: Partial<ListedBead> = {}): ListedBead {
  return { id, title: id, status: 'open', priority: 2, issue_type: 'task', labels: [], dependencies: [], ...o };
}

const APPROVED = 'plan-approved 2026-11-01T10:00:00.000Z';

function setup(rows: ListedBead[]) {
  const writes: string[] = [];
  const beads = {
    listAll: async () => rows,
    close: async (id: string, reason: string) => void writes.push(`close ${id} ${reason}`),
    reopen: async (id: string) => void writes.push(`reopen ${id}`),
    setStatus: async (id: string, s: string) => void writes.push(`status ${id} ${s}`),
  };
  const trackerDir = tmpDir('strand-status-');
  const c = { beads, config: { trackerDir, workspaceRoot: trackerDir } } as never;
  return { c, writes, trackerDir, done: () => rmSync(trackerDir, { recursive: true, force: true }) };
}

const live = { hasLiveTerminal: false };

test('closeWontDo closes a branchless bead with the won\'t do reason and clears its bindings', async () => {
  const x = setup([bead('t-1', { status: 'in_progress' })]);
  try {
    writeBinding(x.trackerDir, 'a', { bead: 't-1', epic: 't-9' });
    assert.deepEqual(await closeWontDo(x.c, 't-1', '  superseded by the new flow ', live), { unbound: 1, failed: 0 });
    assert.deepEqual(x.writes, ["close t-1 won't do: superseded by the new flow"]);
    assert.deepEqual(readBinding(x.trackerDir, 'a'), { epic: 't-9' });
  } finally {
    x.done();
  }
});

test('closeWontDo refuses a blank or over-long reason, and writes nothing', async () => {
  const x = setup([bead('t-1')]);
  try {
    await assert.rejects(closeWontDo(x.c, 't-1', '  ', live), { code: 'invalid', message: 'Say why it will not be done.' });
    await assert.rejects(closeWontDo(x.c, 't-1', 'x'.repeat(501), live), { code: 'invalid' });
    assert.deepEqual(x.writes, []);
  } finally {
    x.done();
  }
});

test('closeWontDo refuses a bead with a branch, a PR, a live terminal or already closed, and it stays as it was', async () => {
  const x = setup([bead('t-br', { labels: ['branch:kmg/x'] }), bead('t-pr', { labels: ['pr:o/r#1'] }), bead('t-cl', { status: 'closed' }), bead('t-1')]);
  try {
    await assert.rejects(closeWontDo(x.c, 't-br', 'r', live), { code: 'refused', message: 'It has a branch. It closes when its PR merges.' });
    await assert.rejects(closeWontDo(x.c, 't-pr', 'r', live), { code: 'refused', message: 'It has a PR. It closes when the PR merges.' });
    await assert.rejects(closeWontDo(x.c, 't-cl', 'r', live), { code: 'refused', message: 'It is closed already.' });
    await assert.rejects(closeWontDo(x.c, 't-1', 'r', { hasLiveTerminal: true }), { code: 'refused', message: 'Stop the session first.' });
    await assert.rejects(closeWontDo(x.c, 't-nope', 'r', live), { code: 'not-found' });
    assert.deepEqual(x.writes, []);
  } finally {
    x.done();
  }
});

test('reopenBead opens a branchless closed bead, in progress when its plan was approved', async () => {
  const x = setup([bead('t-1', { status: 'closed' }), bead('t-2', { status: 'closed', notes: APPROVED })]);
  try {
    assert.deepEqual(await reopenBead(x.c, 't-1'), { status: 'open' });
    assert.deepEqual(await reopenBead(x.c, 't-2'), { status: 'in_progress' });
    assert.deepEqual(x.writes, ['reopen t-1', 'reopen t-2', 'status t-2 in_progress']);
  } finally {
    x.done();
  }
});

test('reopenBead refuses a closed bead with a branch and a bead that is not closed', async () => {
  const x = setup([bead('t-br', { status: 'closed', labels: ['branch:kmg/x'] }), bead('t-1')]);
  try {
    await assert.rejects(reopenBead(x.c, 't-br'), { code: 'refused', message: 'It has a branch. File a new bead for more work.' });
    await assert.rejects(reopenBead(x.c, 't-1'), { code: 'refused', message: 'It is not closed.' });
    await assert.rejects(reopenBead(x.c, 't-nope'), { code: 'not-found' });
    assert.deepEqual(x.writes, []);
  } finally {
    x.done();
  }
});
