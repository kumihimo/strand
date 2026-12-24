// Epics and milestones against a throwaway tracker: close, reopen, delete, and which beads are in one.
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Beads, type ListedBead } from '../src/core/bd.ts';
import { reopenBead } from '../src/core/bead-actions.ts';
import { readBinding, writeBinding } from '../src/core/binding.ts';
import { NAMED_MAX, containerQuestion, type ContainerPlan } from '../src/core/container-rules.ts';
import { Model } from '../src/cockpit/model.ts';
import { PlanError, closeContainer, deleteContainer, placeBeads } from '../src/core/containers.ts';
import { createBead, type NewBeadInput } from '../src/core/create-bead.ts';
import { StaleEditError, beadVersion, editBead, type BeadEdit } from '../src/core/edit-bead.ts';
import { run } from '../src/core/exec.ts';
import { managerFor, recordManagerStart } from '../src/core/sessions.ts';
import { initBeads } from '../src/core/tracker.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

const hasBd = await run('bd', ['--version']).then((r) => r.code === 0, () => false);
const skip = hasBd ? false : 'bd not on PATH';

let dir = '';
let beads: Beads;
let ctx: never;
before(async () => {
  if (skip) return;
  dir = tmpDir('strand-cont-');
  await initBeads(dir, { prefix: 't' });
  beads = new Beads(dir);
  ctx = { beads, env: {}, config: { trackerDir: dir, artefactsVcs: 'none' } } as never;
});

const OFF = { session: false, chat: false };
const make = async (type: string, title: string, more: Partial<NewBeadInput> = {}) => (await createBead(ctx, { title, type, ...more })).id;
const rows = async () => new Map((await beads.listAll()).map((b) => [b.id, b]));
const bead = async (id: string): Promise<ListedBead> => (await rows()).get(id) ?? assert.fail(`${id} is gone`);
const edit = async (id: string, e: BeadEdit) => editBead(ctx, id, e, { version: beadVersion(await beads.show(id)) });
/** What the call asks before it writes. */
const asks = async (p: Promise<unknown>): Promise<ContainerPlan> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof PlanError) return e.plan;
    throw e;
  }
  return assert.fail('it did not ask');
};

test('closing an epic with open beads names them, sub-epics too, and leaves them as they are', { skip }, async () => {
  const e = await make('epic', 'Close me');
  const sub = await make('epic', 'Under it', { parent: e });
  const a = await make('task', '--force', { parent: e });
  const deep = await make('task', 'Deep', { parent: sub });
  const done = await make('task', 'Done', { parent: e });
  await beads.close(done, 'done');
  writeBinding(dir, 's-close', { bead: e });

  const plan = await asks(closeContainer(ctx, e, { live: OFF }));
  assert.deepEqual(plan.beads.map((b) => b.id).sort(), [sub, a, deep].sort());
  const q = containerQuestion(plan);
  assert.match(q.title, new RegExp(`^Close epic ${e} Close me\\?$`));
  assert.match(q.text, /3 beads in it are still open\. Closing it does not close or change them\./);
  assert.ok(q.beads.includes(`${a} --force`));
  assert.equal((await bead(e)).status, 'open');

  // Another bead is closed elsewhere before the answer: it asks again.
  await beads.close(deep, 'done');
  const again = await asks(closeContainer(ctx, e, { token: plan.token, live: OFF }));
  assert.equal(again.beads.length, 2);
  assert.deepEqual(await closeContainer(ctx, e, { token: again.token, live: OFF }), { unbound: 1, failed: 0 });
  assert.equal((await bead(e)).status, 'closed');
  assert.deepEqual([(await bead(a)).status, (await bead(a)).parent, (await bead(sub)).status], ['open', e, 'open']);
  assert.equal(readBinding(dir, 's-close').bead, undefined);

  await assert.rejects(closeContainer(ctx, e, { live: OFF }), { code: 'refused', message: 'It is closed already.' });
  await reopenBead(ctx, e);
  assert.equal((await bead(e)).status, 'open');
});

test('an epic or a milestone with nothing open in it closes without a question', { skip }, async () => {
  for (const type of ['epic', 'milestone']) {
    const id = await make(type, `Empty ${type}`);
    await closeContainer(ctx, id, { live: OFF });
    assert.equal((await bead(id)).status, 'closed');
    await reopenBead(ctx, id);
    assert.equal((await bead(id)).status, 'open');
  }
});

test('closing an epic that is blocked says by what, and closes only after a yes', { skip }, async () => {
  const e = await make('epic', 'Waits');
  const [open, soft, done] = [await make('epic', 'Must be first'), await make('epic', 'Counts too'), await make('epic', 'Was first')];
  for (const x of [open, done]) await beads.addDep(e, x);
  assert.equal((await runWith('bd', ['dep', 'add', e, soft, '--type', 'conditional-blocks'], { cwd: dir, env: { ...baseEnv(), BEADS_DIR: join(dir, '.beads') } })).code, 0);
  await closeContainer(ctx, done, { live: OFF });
  const plan = await asks(closeContainer(ctx, e, { live: OFF }));
  assert.deepEqual([plan.beads, plan.blockers.map((b) => b.id).sort()], [[], [open, soft].sort()]);
  assert.match(containerQuestion(plan).text, new RegExp(`It still waits for 2 open beads: .*${open} Must be first`));
  assert.equal((await bead(e)).status, 'open');
  await closeContainer(ctx, soft, { live: OFF });
  const again = await asks(closeContainer(ctx, e, { token: plan.token, live: OFF }));
  assert.deepEqual(again.blockers, [{ id: open, title: 'Must be first' }]);
  await closeContainer(ctx, e, { token: again.token, live: OFF });
  assert.equal((await bead(e)).status, 'closed');
});

test('a parent is open and no milestone, for a bead of any type; an old one does not hold back an edit', { skip }, async () => {
  const [e, shut, m] = [await make('epic', 'Open parent'), await make('epic', 'Shut parent'), await make('milestone', 'No parent')];
  const t = await make('task', 'Has a parent', { parent: shut });
  await closeContainer(ctx, shut, { token: (await asks(closeContainer(ctx, shut, { live: OFF }))).token, live: OFF });
  for (const [parent, message] of [[shut, `Epic ${shut} is closed. Reopen it, or choose another.`], [m, `${m} is a milestone. Choose an epic.`], ['t-nope', 'Bead t-nope was not found. It may be deleted, or the id is wrong.']] as const) {
    await assert.rejects(make('task', 'New one', { parent }), { message });
    await assert.rejects(edit(await make('bug', `Moves to ${parent}`, { parent: e }), { parent }), { message });
  }
  assert.deepEqual((await edit(t, { title: 'Still under it', parent: shut })).changed, ['title']);
  // filing.md: under an epic, directly or through a chain of parents.
  assert.equal((await bead(await make('task', 'Under a task', { parent: await make('task', 'In the chain', { parent: e }) }))).status, 'open');
});

test('closing a milestone names its open beads, epics too', { skip }, async () => {
  const m = await make('milestone', 'v2');
  const e = await make('epic', 'In v2', { milestone: m });
  const a = await make('task', 'Task in v2', { parent: e, milestone: m });
  const plan = await asks(closeContainer(ctx, m, { live: OFF }));
  assert.deepEqual(plan.beads.map((b) => b.id).sort(), [a, e].sort());
  await closeContainer(ctx, m, { token: plan.token, live: OFF });
  assert.deepEqual((await bead(a)).labels, [`milestone:${m}`]);
});

test('an epic with children, open or closed, is not deleted, and its children stay', { skip }, async () => {
  const e = await make('epic', 'Delete me');
  const other = await make('epic', 'Other');
  const a = await make('task', 'Child', { parent: e });
  const sub = await make('epic', 'Sub', { parent: e });
  await beads.close(a, 'done');
  await assert.rejects(deleteContainer(ctx, e, { live: OFF }), { code: 'refused', message: '2 beads are under it. Move them to another epic first, closed ones too.' });
  await placeBeads(ctx, 'epic', { ids: [a], into: other, from: { [a]: e } });
  await assert.rejects(deleteContainer(ctx, e, { live: OFF }), { code: 'refused' });
  await placeBeads(ctx, 'epic', { ids: [sub], into: null, from: { [sub]: e } });
  const plan = await asks(deleteContainer(ctx, e, { live: OFF }));
  assert.match(containerQuestion(plan).text, /This cannot be undone/);
  await deleteContainer(ctx, e, { token: plan.token, live: OFF });
  const now = await rows();
  assert.equal(now.has(e), false);
  assert.deepEqual([now.get(a)!.parent, now.get(a)!.status, now.get(sub)!.parent], [other, 'closed', undefined]);
});

test('deleting a milestone takes only its label from its beads', { skip }, async () => {
  const m = await make('milestone', 'Gone', { due: '2027-01-15' });
  const e = await make('epic', 'Stays', { milestone: m });
  const a = await make('task', 'Stays too', { parent: e, milestone: m, repo: 'orders' });
  await beads.close(a, 'done');
  recordManagerStart(dir, { sessionId: 'chat-1', scope: m });
  const plan = await asks(deleteContainer(ctx, m, { live: OFF }));
  assert.deepEqual([plan.beads.length, plan.chat], [2, true]);
  assert.match(containerQuestion(plan).text, /2 beads will be in no milestone\. They are not deleted\..*manager chat may still run/);
  // A bead joins it before the answer.
  const late = await make('task', 'Late', { parent: e, milestone: m });
  const again = await asks(deleteContainer(ctx, m, { token: plan.token, live: OFF }));
  assert.equal(again.beads.length, 3);
  await deleteContainer(ctx, m, { token: again.token, live: OFF });
  const now = await rows();
  assert.equal(now.has(m), false);
  assert.deepEqual([now.get(a)!.labels, now.get(a)!.status, now.get(a)!.parent], [['repo:orders'], 'closed', e]);
  assert.deepEqual([now.get(e)!.labels, now.get(late)!.labels], [[], []]);
  assert.equal(managerFor(dir, 'chat-1')?.released, true, 'its chat is not offered to resume');
});

test('a milestone that could not lose every bead stays, says how far it got, and can be deleted again', { skip }, async () => {
  const m = await make('milestone', 'Half');
  const e = await make('epic', 'Half epic');
  const a = await make('task', 'Half a', { parent: e, milestone: m });
  const b = await make('task', 'Half b', { parent: e, milestone: m });
  const plan = await asks(deleteContainer(ctx, m, { live: OFF }));
  const half = Object.create(beads) as Beads;
  half.updateMany = async (ids, f) => {
    await beads.updateMany(ids.slice(0, 1), f);
    throw new Error('disk full');
  };
  const broken = { beads: half, env: {}, config: { trackerDir: dir, artefactsVcs: 'none' } } as never;
  await assert.rejects(deleteContainer(broken, m, { token: plan.token, live: OFF }), { message: 'Not deleted: 1 bead is still in it, 1 of 2 taken out (disk full). Delete it again to go on.' });
  assert.equal((await bead(m)).status, 'open');
  const rest = await asks(deleteContainer(ctx, m, { live: OFF }));
  assert.equal(rest.beads.length, 1);
  await deleteContainer(ctx, m, { token: rest.token, live: OFF });
  const now = await rows();
  assert.deepEqual([now.has(m), now.get(a)!.labels, now.get(b)!.labels], [false, [], []]);
});

test('an edit elsewhere since the question asks again; a live session or chat refuses', { skip }, async () => {
  const e = await make('epic', 'Watched');
  const plan = await asks(deleteContainer(ctx, e, { live: OFF }));
  await beads.update(e, { title: 'Watched closely' });
  assert.equal((await asks(deleteContainer(ctx, e, { token: plan.token, live: OFF }))).title, 'Watched closely');
  for (const act of [closeContainer, deleteContainer]) {
    await assert.rejects(act(ctx, e, { live: { session: true, chat: false } }), { message: 'Stop the session first.' });
    await assert.rejects(act(ctx, e, { live: { session: false, chat: true } }), { message: 'Stop its manager chat first.' });
    await assert.rejects(act(ctx, 't-gone', { live: OFF }), { code: 'not-found' });
  }
  const task = await make('task', 'No container', { parent: e });
  await assert.rejects(closeContainer(ctx, task, { live: OFF }), { code: 'invalid' });
});

test('beads move between epics in one call and keep their ids; a move made elsewhere is not undone', { skip }, async () => {
  const e1 = await make('epic', 'From');
  const e2 = await make('epic', 'To');
  const e3 = await make('epic', 'Elsewhere');
  const ids: string[] = [];
  for (let i = 0; i < 25; i++) ids.push((await beads.create({ title: `Bead ${i}`, type: 'task', parent: e1 })).id);
  const from = Object.fromEntries(ids.map((id) => [id, e1]));
  await beads.update(ids[3]!, { parent: e3 });
  await assert.rejects(placeBeads(ctx, 'epic', { ids, into: e2, from }), { code: 'refused', message: `${ids[3]} is in ${e3} now. Nothing was changed.` });
  assert.equal((await bead(ids[0]!)).parent, e1);
  from[ids[3]!] = e3;
  const groups: number[] = [];
  const counted = Object.create(beads) as Beads;
  counted.updateMany = async (some, f) => (groups.push(some.length), beads.updateMany(some, f));
  assert.deepEqual(await placeBeads({ beads: counted }, 'epic', { ids, into: e2, from }), { changed: 25 });
  assert.ok(Math.max(...groups) <= 10, `bd is slow at moving parents: ${groups}`);
  const now = await rows();
  for (const id of ids) assert.equal(now.get(id)!.parent, e2, id);
});

test('a label of a milestone that is gone is no milestone: the bead can be put in one', { skip }, async () => {
  const m = await make('milestone', 'Still here');
  const t = (await beads.create({ title: 'Left over', type: 'task', labels: ['milestone:t-gone'] })).id;
  assert.deepEqual(await placeBeads(ctx, 'milestone', { ids: [t], into: m, from: { [t]: null } }), { changed: 1 });
  assert.deepEqual((await bead(t)).labels, [`milestone:${m}`]);
});

test('the read model has closed epics, and the epics of a milestone beside its beads', { skip }, async () => {
  const m = await make('milestone', 'Holds an epic');
  const e = await make('epic', 'In a milestone', { milestone: m });
  await closeContainer(ctx, e, { live: OFF });
  const model = new Model(ctx);
  assert.equal((await model.epics()).find((x) => x.id === e)?.status, 'closed');
  const got = (await model.milestones()).find((x) => x.id === m)!;
  assert.deepEqual([got.epics.map((x) => x.id), got.children, got.total], [[e], [], 0]);
});

test('an epic goes under no bead below it, and a closed epic takes no beads', { skip }, async () => {
  const top = await make('epic', 'Top');
  const mid = await make('epic', 'Mid', { parent: top });
  const low = await make('epic', 'Low', { parent: mid });
  const m = await make('milestone', 'No epic');
  await assert.rejects(placeBeads(ctx, 'epic', { ids: [top], into: low }), { message: `${low} is under ${top}, so it cannot be its parent.` });
  await assert.rejects(placeBeads(ctx, 'epic', { ids: [top], into: top }), { message: 'A bead cannot be its own parent.' });
  await assert.rejects(placeBeads(ctx, 'epic', { ids: [m], into: top }), { message: 'A milestone cannot be in an epic.' });
  await assert.rejects(edit(top, { parent: low }), { message: `${low} is under ${top}, so it cannot be its parent.` });
  await assert.rejects(edit(top, { parent: m }), { message: `${m} is a milestone. Choose an epic.` });
  assert.deepEqual((await edit(mid, { parent: '' })).changed, ['parent']);
  await closeContainer(ctx, mid, { token: (await asks(closeContainer(ctx, mid, { live: OFF }))).token, live: OFF });
  await assert.rejects(placeBeads(ctx, 'epic', { ids: [top], into: mid }), { message: `Epic ${mid} is closed. Reopen it, or choose another.` });
  assert.equal((await bead(top)).parent, undefined);
});

test('an edit takes the fields of its kind, checks them, and is refused when the bead moved on', { skip }, async () => {
  const m = await make('milestone', 'Edited', { due: '2027-01-15' });
  const e = await make('epic', 'Edited epic');
  const opened = beadVersion(await beads.show(m));
  await edit(m, { title: 'Edited twice', due: '2027-02-01', priority: 1, description: '-rf' });
  const now = await beads.show(m);
  assert.deepEqual([now.title, now.due_at?.slice(0, 10), now.priority, now.description], ['Edited twice', '2027-02-01', 1, '-rf']);
  await assert.rejects(editBead(ctx, m, { title: 'Mine' }, { version: opened }), StaleEditError);
  await edit(m, { due: '' });
  assert.equal((await beads.show(m)).due_at ?? undefined, undefined);
  for (const [id, bad, msg] of [
    [m, { due: 'soon' }, /due date/],
    [m, { parent: e }, /A milestone cannot be in an epic/],
    [m, { milestone: m }, /cannot be in a milestone/],
    [m, { type: 'task' }, / and cannot change to /],
    [e, { type: 'milestone' }, / and cannot change to /],
    [e, { due: '2027-01-15' }, /Only a milestone has a due date\./],
  ] as const) await assert.rejects(edit(id, bad), msg);

  // The milestone label and the due date do not move bd's own time stamp, so the version covers them.
  const v = beadVersion(await beads.show(e));
  await placeBeads(ctx, 'milestone', { ids: [e], into: m });
  await assert.rejects(editBead(ctx, e, { milestone: '' }, { version: v }), StaleEditError);
});

test('a bead filed under an epic gets the milestone chosen for it, not the one of the epic', { skip }, async () => {
  const m = await make('milestone', 'Epic only');
  const e = await make('epic', 'In a milestone', { milestone: m });
  assert.deepEqual((await bead(await make('task', 'Not in it', { parent: e }))).labels, []);
});

test('the question names a few beads and counts the rest', () => {
  const beadsOf = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `t-${i}`, title: `Bead ${i}` }));
  const plan = (n: number): ContainerPlan => ({ id: 't-e', kind: 'epic', title: 'E', action: 'close', beads: beadsOf(n), blockers: [], chat: false, token: 'x' });
  assert.equal(containerQuestion(plan(NAMED_MAX)).beads.length, NAMED_MAX);
  const many = containerQuestion(plan(60), true);
  assert.deepEqual([many.beads.length, many.beads.at(-1)], [NAMED_MAX + 1, `and ${60 - NAMED_MAX} more`]);
  assert.match(many.text, /^This changed since you were asked\. 60 beads in it are still open\./);
  assert.match(containerQuestion(plan(1)).text, /^1 bead in it is still open\. Closing it does not close or change that bead\.$/);
});
