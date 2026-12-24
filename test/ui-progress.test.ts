import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BeadCard, Epic, Milestone } from '../src/cockpit/model.ts';
import { Model } from '../src/cockpit/model.ts';
import { initialState } from '../src/tui/state.ts';
import { lineText } from '../src/tui/text.ts';
import { rowsOf } from '../src/tui/views.ts';
import { DEFAULT_VIEW, applyEpics, shownEpics, type ViewState } from '../ui/src/lib/filter.ts';
import { DONE_PART, OPEN_PART, STATE_STRIPS, epicEmptyText, epicProgress, milestoneProgress, percentDone, percentText } from '../ui/src/lib/progress.ts';

const card = (o: Partial<BeadCard>): BeadCard => ({
  id: 'b-1', title: 't', type: 'task', priority: 2, status: 'open', stage: 'backlog',
  ready: false, blockedBy: [], live: false, needsYou: false, held: false, awaitingApproval: false, ciUnknown: false, labels: [], context: [], ...o,
});
/** `done` closed beads of `total`. */
const beads = (done: number, total: number): BeadCard[] =>
  Array.from({ length: total }, (_, i) => card({ id: `b-${i}`, ...(i < done ? { status: 'closed', stage: 'done' } : { ready: true }) }));
const epic = (done: number, total: number, subEpics = 0): Epic => ({
  id: 'e-1', title: 'An epic', priority: 1, status: 'open', total, subEpics, counts: { closed: done, inProgress: 0, ready: total - done, blocked: 0 }, children: beads(done, total),
});
const milestone = (done: number, total: number): Milestone => ({
  id: 'm-1', title: 'A milestone', status: 'open', priority: 2, done, total, children: beads(done, total), epics: [],
  counts: { backlog: total - done, specify: 0, build: 0, verify: 0, review: 0, done },
});

test('AT-2 percent is closed over all, rounded', () => {
  for (const [done, total, want] of [[1, 2, 50], [1, 3, 33], [2, 3, 67], [1, 8, 13], [7, 7, 100], [0, 7, 0]] as const) assert.equal(percentDone(done, total), want, `${done} of ${total}`);
});

test('AT-2 100 only when all are closed, 0 only when none are', () => {
  assert.equal(percentDone(1, 1000), 1);
  assert.equal(percentDone(999, 1000), 99);
  for (let total = 1; total <= 300; total++) {
    for (let done = 0; done <= total; done++) {
      const p = percentDone(done, total)!;
      assert.equal(p === 100, done === total, `${done} of ${total}: ${p}`);
      assert.equal(p === 0, done === 0, `${done} of ${total}: ${p}`);
    }
  }
});

test('AT-2 an epic and a milestone with the same beads show the same percent', () => {
  for (const [done, total] of [[0, 4], [1, 8], [299, 300], [4, 4]] as const) assert.equal(epicProgress(epic(done, total)), milestoneProgress(milestone(done, total)));
});

test('AT-3 no beads: the text says so and there is no percent', () => {
  assert.equal(percentDone(0, 0), undefined);
  assert.equal(epicProgress(epic(0, 0)), undefined);
  assert.equal(milestoneProgress(milestone(0, 0)), undefined);
  assert.equal(percentText(undefined), 'No beads');
  assert.equal(percentText(0), '0%');
  assert.equal(percentText(13), '13%');
});

test('AT-3 an epic that holds only epics says it has no beads of its own', () => {
  assert.equal(epicEmptyText(epic(0, 0)), 'No beads');
  assert.equal(epicEmptyText(epic(0, 0, 2)), 'No beads of its own');
});

test('AT-5 only done is a full, filled bar: an open state is a thinner strip, and the open part is hollow', () => {
  const height = (c: string) => Number(/(?:^| )h-([\d.]+)(?: |$)/.exec(c)?.[1] ?? assert.fail(`no height in ${c}`));
  const colour = (c: string) => c.split(' ').at(-1)!.replace(/^(bg|ring)-/, '');
  assert.match(DONE_PART, /(^| )bg-/);
  for (const [state, look] of Object.entries(STATE_STRIPS)) assert.ok(height(look) <= height(DONE_PART) / 3 && colour(look) !== colour(DONE_PART), `${state} looks like done: ${look}`);
  assert.equal(height(OPEN_PART), height(DONE_PART));
  assert.doesNotMatch(OPEN_PART, /(^| )bg-/);
});

test('AT-4 no filter changes the percent, Hide closed included', () => {
  const e = epic(3, 8);
  const views: Partial<ViewState>[] = [{ hideClosed: true }, { hideClosed: false }, { hideClosed: false, status: ['closed'] }, { status: ['open'] }, { text: 'b-5' }, { hideEmptyEpics: false, text: 'no such bead' }, { stage: ['done'] }];
  const rows = new Set<number>();
  for (const v of views) {
    for (const out of [applyEpics([e], { ...DEFAULT_VIEW, ...v }), shownEpics([e], { ...DEFAULT_VIEW, ...v }, []).epics]) {
      assert.equal(out.length, 1, JSON.stringify(v));
      assert.equal(epicProgress(out[0]!), 38, JSON.stringify(v));
      rows.add(out[0]!.children.length);
    }
  }
  assert.ok(rows.size > 3, 'the filters do change the rows');
});

test('AT-2 the read model gives an epic the number of its beads', async () => {
  const model = Object.create(Model.prototype) as Model;
  const cards = [...beads(1, 3), card({ id: 'sub', type: 'epic' })];
  const e = { id: 'e-1', title: 'An epic', issue_type: 'epic', status: 'open', priority: 1 };
  Object.assign(model, { snapshot: async () => ({ beads: new Map([[e.id, e]]), children: new Map([[e.id, cards.map((c) => c.id)]]), cards: new Map([card({ id: e.id, type: 'epic' }), ...cards].map((c) => [c.id, c])) }) });
  const [got] = await model.epics();
  assert.deepEqual([got!.total, got!.children.length, got!.subEpics, epicProgress(got!)], [3, 3, 1, 33], 'an epic under it is no bead of its own');
});

test('AT-1, AT-3, AT-4 the TUI shows the same percent, or that there are no beads', () => {
  const screen = (view: 'epics' | 'milestones', done: number, total: number, filter: Partial<ViewState> = {}, subEpics = 0) => {
    const s = { ...initialState(80, 24), view, filter: { ...DEFAULT_VIEW, ...filter }, data: { epics: [epic(done, total, subEpics)], milestones: [milestone(done, total)] } } as unknown as Parameters<typeof rowsOf>[0];
    return rowsOf(s).flatMap((r) => r.lines.map(lineText)).join('\n');
  };
  assert.match(screen('epics', 1, 8), /^ +13% · 1\/8 closed/m);
  assert.match(screen('epics', 1, 8, { hideClosed: false, text: 'b-3' }), /^ +13% · 1\/8 closed/m);
  assert.match(screen('milestones', 299, 300), /^ +99% · 299\/300 done/m);
  assert.match(screen('epics', 0, 0, {}, 1), /No beads of its own/);
  for (const view of ['epics', 'milestones'] as const) {
    assert.match(screen(view, 0, 0), /No beads/);
    assert.doesNotMatch(screen(view, 0, 0), /%|0\/0/);
    assert.equal(screen(view, 0, 0).match(/No beads/g)!.length, 1, 'said once');
  }
});
