import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bead, ListedBead } from '../src/core/bd.ts';
import { ActionError } from '../src/core/bead-rules.ts';
import { createBead } from '../src/core/create-bead.ts';
import { placeBeads } from '../src/core/containers.ts';
import { milestoneOf, orderMilestones, type MilestoneRef } from '../src/core/milestones.ts';

const row = (over: Partial<ListedBead>): ListedBead => ({ id: 'x-1', title: 'T', status: 'open', priority: 2, issue_type: 'task', labels: [], dependencies: [], ...over });

/** A fake Beads over `rows`: records updates and creates. */
function fake(rows: ListedBead[]) {
  const updates: { ids: string[]; f: Record<string, unknown> }[] = [];
  const created: Record<string, unknown>[] = [];
  const beads = {
    async listAll() {
      return rows;
    },
    async list() {
      return [] as Bead[];
    },
    async updateMany(ids: string[], f: { addLabels?: string[]; removeLabels?: string[] }) {
      updates.push({ ids, f });
      for (const r of rows) if (ids.includes(r.id)) r.labels = [...r.labels.filter((l) => !f.removeLabels?.includes(l)), ...(f.addLabels ?? [])];
    },
    async create(i: Record<string, unknown>) {
      created.push(i);
      return { id: 'x-new', title: i.title, status: 'open', priority: 2, issue_type: i.type, labels: i.labels ?? [], dependencies: [] } as unknown as Bead;
    },
  };
  return { ctx: { beads } as never, updates, created };
}

const M_A = row({ id: 'x-ma', title: 'MVP', issue_type: 'milestone' });
const M_B = row({ id: 'x-mb', title: 'v1.1', issue_type: 'milestone' });

test('milestoneOf reads the first milestone: label', () => {
  assert.equal(milestoneOf(['repo:a', 'milestone:x-ma']), 'x-ma');
  assert.equal(milestoneOf(['repo:a']), undefined);
});

test('AT-4 milestones order: open first, due date ascending with none last, then priority, then title', () => {
  const m = (id: string, o: Partial<MilestoneRef>): MilestoneRef => ({ id, title: id, status: 'open', priority: 2, ...o });
  const list = [
    m('closed-early', { status: 'closed', due: '2026-01-01' }),
    m('no-due-p1', { priority: 1 }),
    m('late', { due: '2027-06-01' }),
    m('no-due-b', { title: 'b' }),
    m('early', { due: '2027-01-15' }),
    m('no-due-a', { title: 'a' }),
    m('early-p0', { due: '2027-01-15', priority: 0 }),
  ];
  assert.deepEqual(
    orderMilestones(list).map((x) => x.id),
    ['early-p0', 'early', 'late', 'no-due-p1', 'no-due-a', 'no-due-b', 'closed-early'],
  );
});

const setMilestone = (ctx: never, ids: unknown, into: unknown) => placeBeads(ctx, 'milestone', { ids, into });

test('beads get the milestone label in place of the one they had, in one update for all', async () => {
  const { ctx, updates } = fake([M_A, M_B, row({ id: 'x-1', labels: ['repo:a', 'milestone:x-ma'] }), row({ id: 'x-2' }), row({ id: 'x-3', labels: ['milestone:x-mb'] })]);
  assert.deepEqual(await setMilestone(ctx, ['x-1', 'x-2', 'x-3'], 'x-mb'), { changed: 2 });
  assert.deepEqual(updates, [{ ids: ['x-1', 'x-2'], f: { removeLabels: ['milestone:x-ma'], addLabels: ['milestone:x-mb'] } }]);
});

test('null takes them out; a bead already right is left alone', async () => {
  const { ctx, updates } = fake([M_A, row({ id: 'x-1', labels: ['milestone:x-ma'] }), row({ id: 'x-2' })]);
  assert.deepEqual(await setMilestone(ctx, ['x-1', 'x-2'], null), { changed: 1 });
  assert.deepEqual(updates, [{ ids: ['x-1'], f: { removeLabels: ['milestone:x-ma'], addLabels: [] } }]);
});

test('an id that is not an open milestone is refused, and nothing is written', async () => {
  for (const bad of ['x-1', 'x-gone', 'bad id', '--help', 'x-mc']) {
    const { ctx, updates } = fake([M_A, row({ id: 'x-mc', issue_type: 'milestone', status: 'closed' }), row({ id: 'x-1' })]);
    await assert.rejects(setMilestone(ctx, ['x-1'], bad), (e) => e instanceof ActionError && e.code === 'invalid' && /[Mm]ilestone|bead id/.test(e.message));
    assert.equal(updates.length, 0);
  }
});

test('bad bead ids, unknown beads, a milestone put in a milestone and an empty list are refused', async () => {
  const cases: [unknown, RegExp][] = [
    [[], /Choose at least one bead/],
    ['x-1', /Choose at least one bead/],
    [['bad id'], /is not a bead id/],
    [['x-gone'], /was not found/],
    [['x-ma'], /milestone cannot/],
  ];
  for (const [ids, msg] of cases) {
    const { ctx, updates } = fake([M_A, row({ id: 'x-1' })]);
    await assert.rejects(setMilestone(ctx, ids, 'x-ma'), (e) => e instanceof ActionError && msg.test(e.message), String(ids));
    assert.equal(updates.length, 0);
  }
});

test('AT-6 createBead with a milestone checks it is a milestone bead and adds its label', async () => {
  const ok = fake([M_A, row({ id: 'x-1' }), row({ id: 'x-e', issue_type: 'epic' })]);
  await createBead(ok.ctx, { title: 'Fix it', type: 'bug', parent: 'x-e', milestone: 'x-ma' });
  assert.deepEqual(ok.created[0]!.labels, ['milestone:x-ma']);
  const bad = fake([M_A, row({ id: 'x-1' }), row({ id: 'x-e', issue_type: 'epic' })]);
  await assert.rejects(createBead(bad.ctx, { title: 'Fix it', type: 'bug', parent: 'x-e', milestone: 'x-1' }), /not a milestone/);
  assert.equal(bad.created.length, 0);
});

test('a milestone takes a due date, a story and a priority, and no parent and no milestone', async () => {
  const { ctx, created } = fake([M_A, row({ id: 'x-e', issue_type: 'epic' })]);
  await createBead(ctx, { title: 'MVP', type: 'milestone', priority: 1, description: '--first', due: '2027-01-15' });
  assert.deepEqual(created[0], { title: 'MVP', type: 'milestone', priority: 1, labels: [], parent: undefined, description: '--first', acceptance: undefined, due: '2027-01-15' });
  await createBead(ctx, { title: 'Later', type: 'milestone', due: '' });
  assert.equal(created[1]!.due, undefined);
  for (const [more, msg] of [
    [{ title: '' }, /title/],
    [{ title: 'x'.repeat(61) }, /60/],
    [{ due: '15/01/2027' }, /due date/],
    [{ due: '2027-02-30' }, /due date/],
    [{ due: 5 }, /due date/],
    [{ parent: 'x-e' }, /A milestone cannot be in an epic/],
    [{ milestone: 'x-ma' }, /cannot be in a milestone/],
    [{ type: 'epic', due: '2027-01-15' }, /Only a milestone has a due date\./],
  ] as const) {
    await assert.rejects(createBead(ctx, { title: 'MVP', type: 'milestone', ...more }), msg);
  }
  assert.equal(created.length, 2);
});

test('the parent of an epic is an open epic', async () => {
  const { ctx, created } = fake([M_A, row({ id: 'x-e', issue_type: 'epic' }), row({ id: 'x-c', issue_type: 'epic', status: 'closed' }), row({ id: 'x-1' })]);
  await createBead(ctx, { title: 'Under it', type: 'epic', parent: 'x-e', milestone: 'x-ma' });
  assert.deepEqual([created[0]!.parent, created[0]!.labels], ['x-e', ['milestone:x-ma']]);
  for (const [parent, msg] of [['x-1', /x-1 is not an epic\. Choose an epic\./], ['x-ma', /x-ma is a milestone\. Choose an epic\./], ['x-c', /Epic x-c is closed/], ['x-gone', /not found/], ['--force', /is not a bead id/]] as const) {
    await assert.rejects(createBead(ctx, { title: 'Under it', type: 'epic', parent }), msg);
  }
  assert.equal(created.length, 1);
});
