import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeBinding } from '../src/core/binding.ts';
import type { ListedBead } from '../src/core/bd.ts';
import type { Snapshot } from '../src/core/snapshot.ts';
import { auditReport, goneHostLines } from '../src/core/audit.ts';
import type { StackHead } from '../src/core/audit.ts';
import { parseStackHeads } from '../src/core/but.ts';
import { knownHostIds } from '../src/cli/commands/audit.ts';
import { writeJournal } from '../src/host/journal.ts';
import { hostFile, journalFile } from '../src/host/paths.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpDir } from './fixtures/tmp.ts';

function bead(id: string, over: Partial<ListedBead> = {}): ListedBead {
  return { id, title: `title ${id}`, status: 'in_progress', priority: 2, issue_type: 'task', labels: [], dependencies: [], ...over };
}

function snap(list: ListedBead[]): Snapshot {
  return { beads: new Map(list.map((b) => [b.id, b])), ids: new Set(list.map((b) => b.id)), prefixes: ['sub'] };
}

const heads = (h: StackHead[]) => async () => h;

test('parseStackHeads reads appliedStacks[].heads[].name, top first, stacks from 1', () => {
  const json = JSON.stringify({
    appliedStacks: [{ heads: [{ name: 'ada/top' }, { name: 'ada/base' }] }, { heads: [{ name: 'ada/other' }] }],
    unappliedStacks: [{ heads: [{ name: 'ada/off' }] }],
  });
  assert.deepEqual(parseStackHeads(`notice line\n${json}\n`), [
    { stack: 1, name: 'ada/top' },
    { stack: 1, name: 'ada/base' },
    { stack: 2, name: 'ada/other' },
  ]);
  assert.deepEqual(parseStackHeads('{}'), []);
});

test('audit: no applied stacks prints nothing', async () => {
  assert.equal(await auditReport('.', snap([]), { heads: heads([]) }), '');
});

test('audit: a stack that matches its beads reports no drift, and quiet prints nothing', async () => {
  const s = snap([
    bead('sub-aa1', { labels: ['branch:ada/top'], dependencies: [{ issue_id: 'sub-aa1', depends_on_id: 'sub-bb2', type: 'blocks' }] }),
    bead('sub-bb2', { labels: ['branch:ada/base'] }),
  ]);
  const h = heads([
    { stack: 1, name: 'ada/top' },
    { stack: 1, name: 'ada/base' },
  ]);
  assert.equal(await auditReport('.', s, { quiet: true, heads: h }), '');
  assert.equal(
    await auditReport('.', s, { heads: h }),
    [
      'Branches and beads: no drift.',
      'Stack 1 (top first)',
      '  ada/top  WIP: sub-aa1 title sub-aa1  [chat: none]',
      '  ada/base  WIP: sub-bb2 title sub-bb2  [chat: none]',
    ].join('\n'),
  );
});

test('audit: every problem gets a "!" line, and the header counts branches with drift', async () => {
  const s = snap([
    bead('sub-aa1', { labels: ['branch:ada/top'] }),
    bead('sub-bb2', { labels: ['branch:ada/mid', 'branch:ada/dup'] }),
    bead('sub-cc3', { status: 'closed', labels: ['branch:ada/done'] }),
  ]);
  const h = heads([
    { stack: 1, name: 'ada/top' },
    { stack: 1, name: 'ada/mid' },
    { stack: 2, name: 'ada/sub-aa1-fix' },
    { stack: 2, name: 'ada/done' },
    { stack: 3, name: 'ada/dup' },
  ]);
  const out = await auditReport('.', s, { quiet: true, heads: h });
  assert.equal(
    out,
    [
      'Branches and beads: 4 with drift. Fix with but reword, bd update --add-label branch:<name>, bd dep add.',
      'Stack 1 (top first)',
      '  ada/top  WIP: sub-aa1 title sub-aa1  [chat: none]',
      '  ada/mid  WIP: sub-bb2 title sub-bb2  [chat: none]',
      '  ! ada/top sits on ada/mid, but bead sub-aa1 does not depend on sub-bb2',
      'Stack 2 (top first)',
      '  ada/sub-aa1-fix  (no bead)',
      '  ! No bead has the label branch:ada/sub-aa1-fix',
      '  ! Bead id in the branch name',
      '  ada/done  DONE: sub-cc3 title sub-cc3  [chat: none]',
      '  ! Bead sub-cc3 is closed but its branch is not merged',
      'Stack 3 (top first)',
      '  ada/dup  WIP: sub-bb2 title sub-bb2  [chat: none]',
      '  ! Bead sub-bb2 also owns ada/mid',
    ].join('\n'),
  );
});

test('audit: the chat column shows the bound session id prefix', async () => {
  const trackerDir = tmpDir('strand-audit-');
  try {
    writeBinding(trackerDir, '0123456789abcdef', { bead: 'sub-aa1' });
    const s = snap([bead('sub-aa1', { labels: ['branch:ada/top'] })]);
    const out = await auditReport('.', s, { trackerDir, heads: heads([{ stack: 1, name: 'ada/top' }]) });
    assert.ok(out.includes('  ada/top  WIP: sub-aa1 title sub-aa1  [chat: session 01234567]'), out);
  } finally {
    rmSync(trackerDir, { recursive: true, force: true });
  }
});

test('audit: a failing but call prints nothing', async () => {
  const out = await auditReport('.', snap([]), {
    heads: async () => {
      throw new Error('not a GitButler project');
    },
  });
  assert.equal(out, '');
});

const HA = 'a'.repeat(32);
const HB = 'b'.repeat(32);
const HC = 'c'.repeat(32);
const e = (sessionId: string, host?: string, endedAt?: string) => ({ sessionId, beadId: 'sub-aa1', host, endedAt });

test('goneHostLines: reports a live entry whose host is neither running nor in the journal', () => {
  const sid = '12345678-aaaa-4bbb-8ccc-0123456789ab';
  const lines = goneHostLines([e(sid, HC)], [HA, HB]);
  assert.deepEqual(lines, [
    `  ! Session 12345678 of bead sub-aa1 ran in a session host that is gone (host cccccccc)`,
    `    Resume it from the cockpit, or run \`strand work sub-aa1 --resume ${sid}\` and end it.`,
  ]);
});

test('goneHostLines: each gone session gets its own hint with its full session id', () => {
  const lines = goneHostLines([e('s1-full-id', HC), e('s2-full-id', HC)], []);
  assert.equal(lines.length, 4);
  assert.match(lines[1]!, /--resume s1-full-id`/);
  assert.match(lines[3]!, /--resume s2-full-id`/);
});

test('goneHostLines: the running host and journal hosts are fine', () => {
  assert.deepEqual(goneHostLines([e('s1', HA), e('s2', HB)], [HA, HB]), []);
});

test('goneHostLines: no running host and no journal reports every hosted entry', () => {
  assert.equal(goneHostLines([e('s1', HA)], []).length, 2);
});

test('goneHostLines: entries without a host or already ended are not reported', () => {
  assert.deepEqual(goneHostLines([e('s1'), e('s2', HC, '2026-01-01T00:00:00Z')], [HA]), []);
});

test('knownHostIds counts the installed and the dev host, running or in a journal, from either cockpit', () => {
  const dir = tmpDir('strand-audit-hosts-');
  const dev = join(dir, 'dev');
  mkdirSync(join(dev, 'run'), { recursive: true });
  mkdirSync(join(dir, 'run'), { recursive: true });
  const info = (id: string) => JSON.stringify({ protocol: 1, version: '1.0.0', pid: process.pid, key: 'a'.repeat(64), id, startedAt: new Date().toISOString() });
  writeFileSync(hostFile(dir), info('a'.repeat(32)));
  writeFileSync(hostFile(dev), info('b'.repeat(32)));
  const entry = (hostId: string) => ({ hostId, sessionId: randomUUID(), beadId: 'x-1', startedAt: '', trackerDir: '/t', pid: 1 });
  writeJournal(journalFile(dir), [entry('c'.repeat(32))]);
  writeJournal(journalFile(dev), [entry('d'.repeat(32))]);
  const want = ['a', 'b', 'c', 'd'].map((x) => x.repeat(32));
  assert.deepEqual([...knownHostIds(dir)].sort(), want);
});
