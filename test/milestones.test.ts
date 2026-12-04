import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Bead, ListedBead } from '../src/core/bd.ts';
import { ActionError } from '../src/core/bead-rules.ts';
import { createBead } from '../src/core/create-bead.ts';
import { createMilestone, milestoneOf, orderMilestones, setMilestone, type MilestoneRef } from '../src/core/milestones.ts';

const row = (over: Partial<ListedBead>): ListedBead => ({ id: 'x-1', title: 'T', status: 'open', priority: 2, issue_type: 'task', labels: [], dependencies: [], ...over });

/** A fake Beads over `rows`: records updates and creates. */
function fake(rows: ListedBead[]) {
  const updates: { id: string; f: Record<string, unknown> }[] = [];
  const created: Record<string, unknown>[] = [];
  const beads = {
    async listAll() {
      return rows;
    },
    async list() {
      return [] as Bead[];
    },
    async update(id: string, f: Record<string, unknown>) {
      updates.push({ id, f });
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

test('AT-5 setMilestone swaps the milestone label for another, in one update per bead', async () => {
  const { ctx, updates } = fake([M_A, M_B, row({ id: 'x-1', labels: ['repo:a', 'milestone:x-ma'] }), row({ id: 'x-2' })]);
  assert.deepEqual(await setMilestone(ctx, ['x-1', 'x-2'], 'x-mb'), { changed: 2 });
  assert.deepEqual(updates, [
    { id: 'x-1', f: { removeLabels: ['milestone:x-ma'], addLabels: ['milestone:x-mb'] } },
    { id: 'x-2', f: { removeLabels: [], addLabels: ['milestone:x-mb'] } },
  ]);
});

test('AT-5 setMilestone with null clears it; a bead already right is left alone', async () => {
  const { ctx, updates } = fake([M_A, row({ id: 'x-1', labels: ['milestone:x-ma'] }), row({ id: 'x-2' })]);
  assert.deepEqual(await setMilestone(ctx, ['x-1', 'x-2'], null), { changed: 1 });
  assert.deepEqual(updates, [{ id: 'x-1', f: { removeLabels: ['milestone:x-ma'], addLabels: [] } }]);
});

test('AT-6 setMilestone refuses an id that is not a milestone bead, and writes nothing', async () => {
  for (const bad of ['x-1', 'x-gone', 'bad id']) {
    const { ctx, updates } = fake([M_A, row({ id: 'x-1' })]);
    await assert.rejects(setMilestone(ctx, ['x-1'], bad), (e) => e instanceof ActionError && e.code === 'invalid' && /milestone/.test(e.message));
    assert.equal(updates.length, 0);
  }
});

test('setMilestone refuses bad bead ids, unknown beads, a milestone put in a milestone, and an empty list', async () => {
  const cases: [unknown, RegExp][] = [
    [[], /no beads/],
    ['x-1', /no beads/],
    [['bad id'], /invalid bead id/],
    [['x-gone'], /not found/],
    [['x-ma'], /milestone cannot/],
  ];
  for (const [ids, msg] of cases) {
    const { ctx, updates } = fake([M_A, row({ id: 'x-1' })]);
    await assert.rejects(setMilestone(ctx, ids, 'x-ma'), (e) => e instanceof ActionError && msg.test(e.message), String(ids));
    assert.equal(updates.length, 0);
  }
});

test('AT-6 createBead with a milestone checks it is a milestone bead and adds its label', async () => {
  const ok = fake([M_A, row({ id: 'x-1' })]);
  await createBead(ok.ctx, { title: 'Fix it', type: 'bug', parent: 'x-e', milestone: 'x-ma' });
  assert.deepEqual(ok.created[0]!.labels, ['milestone:x-ma']);
  const bad = fake([M_A, row({ id: 'x-1' })]);
  await assert.rejects(createBead(bad.ctx, { title: 'Fix it', type: 'bug', parent: 'x-e', milestone: 'x-1' }), /not a milestone/);
  assert.equal(bad.created.length, 0);
});

test('createMilestone files a milestone bead with an optional due date and needs no parent', async () => {
  const { ctx, created } = fake([]);
  const b = await createMilestone(ctx, { title: 'MVP', due: '2027-01-15' });
  assert.equal(b.id, 'x-new');
  assert.deepEqual(created[0], { title: 'MVP', type: 'milestone', priority: 2, due: '2027-01-15' });
  await createMilestone(ctx, { title: 'Later' });
  assert.equal(created[1]!.due, undefined);
});

test('createMilestone refuses a missing title and a bad due date', async () => {
  const { ctx, created } = fake([]);
  for (const [i, msg] of [
    [{ title: '' }, /title/],
    [{ title: 'x'.repeat(61) }, /60/],
    [{ title: 'MVP', due: '15/01/2027' }, /due date/],
    [{ title: 'MVP', due: '2027-02-30' }, /due date/],
  ] as const) {
    await assert.rejects(createMilestone(ctx, i), (e) => e instanceof ActionError && e.code === 'invalid' && msg.test(e.message));
  }
  assert.equal(created.length, 0);
});
