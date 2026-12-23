import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { BeadCard, MilestoneRef } from '../src/cockpit/model.ts';
import { DEFAULT_VIEW, type ViewState } from '../ui/src/lib/filter.ts';
import { EPIC_COLOURS, epicColour, milestoneLanes, NO_MILESTONE_LANE } from '../ui/src/lib/lanes.ts';

const card = (o: Partial<BeadCard>): BeadCard => ({
  id: 'b-1', title: 't', type: 'task', priority: 2, status: 'open', stage: 'backlog',
  ready: false, blockedBy: [], live: false, needsYou: false, held: false, awaitingApproval: false, ciUnknown: false, labels: [], context: [], ...o,
});
const view = (o: Partial<ViewState> = {}): ViewState => ({ ...DEFAULT_VIEW, ...o });
const ms = (id: string, title: string, o: Partial<MilestoneRef> = {}): MilestoneRef => ({ id, title, status: 'open', priority: 2, ...o });

test('AT-10 an epic gets the same palette colour every time; no epic gets none', () => {
  const a = epicColour('sdlc-2rv');
  assert.equal(a, epicColour('sdlc-2rv'));
  assert.match(a!, /^var\(--epic-[1-8]\)$/);
  assert.equal(epicColour(undefined), undefined);
  const seen = new Set(['sdlc-3ju', 'sdlc-cpi', 'sdlc-2rv', 'sdlc-31s', 'sdlc-aqh', 'sdlc-oie', 'sdlc-499', 'sdlc-a4c', 'sdlc-ewd', 'sdlc-fg6'].map(epicColour));
  assert.ok(seen.size >= 5, `ten epics spread over the palette, got ${seen.size} colours`);
});

test('AT-10 every epic colour is a token defined in the light and dark themes', () => {
  const css = readFileSync(new URL('../ui/src/index.css', import.meta.url), 'utf8');
  for (let i = 1; i <= EPIC_COLOURS; i++) {
    for (const sel of [':root {', '.dark {']) {
      const block = css.slice(css.indexOf(sel), css.indexOf('}', css.indexOf(sel)));
      assert.match(block, new RegExp(`--epic-${i}: oklch\\(`), `${sel} --epic-${i}`);
    }
  }
});

test('AT-10 the card, the Epics page and the epic filter take the colour from epicColour', () => {
  for (const f of ['components/Card.tsx', 'views/Epics.tsx', 'components/ViewControls.tsx']) {
    assert.match(readFileSync(new URL(`../ui/src/${f}`, import.meta.url), 'utf8'), /epicColour\(/, f);
  }
});

test('AT-11 lanes follow the milestone order, then No milestone; each keeps the stage columns', () => {
  const cards = [
    card({ id: 'a', milestone: 'm-late', stage: 'build' }),
    card({ id: 'b', milestone: 'm-mvp', stage: 'specify' }),
    card({ id: 'c' }),
    card({ id: 'd', milestone: 'm-mvp', stage: 'build' }),
  ];
  const lanes = milestoneLanes(cards, [ms('m-mvp', 'MVP', { due: '2027-01-15' }), ms('m-late', 'v1.1')], view());
  assert.deepEqual(lanes.map((l) => l.key), ['m-mvp', 'm-late', NO_MILESTONE_LANE]);
  assert.equal(lanes[0].milestone?.title, 'MVP');
  assert.equal(lanes[2].milestone, undefined);
  const mvp = new Map(lanes[0].columns.map((c) => [c.stage, c.shown.map((x) => x.id)]));
  assert.deepEqual([...mvp.keys()], ['backlog', 'queued', 'specify', 'build', 'verify', 'review', 'done']);
  assert.deepEqual([mvp.get('specify'), mvp.get('build')], [['b'], ['d']]);
  assert.equal(lanes[0].shown, 2);
});

test('AT-11 the sort applies inside each lane (priority by default) and lanes with no shown card are hidden', () => {
  const cards = [
    card({ id: 'low', milestone: 'm-1', priority: 3 }),
    card({ id: 'high', milestone: 'm-1', priority: 0 }),
    card({ id: 'z-title', milestone: 'm-1', priority: 1, title: 'a' }),
    card({ id: 'other', milestone: 'm-2', type: 'bug' }),
  ];
  const lanes = milestoneLanes(cards, [ms('m-1', 'One'), ms('m-2', 'Two'), ms('m-3', 'Empty')], view());
  assert.deepEqual(lanes.map((l) => l.key), ['m-1', 'm-2'], 'an empty milestone and an empty No milestone lane are hidden');
  assert.deepEqual(lanes[0].columns[0].shown.map((c) => c.id), ['high', 'z-title', 'low']);
  const byTitle = milestoneLanes(cards, [ms('m-1', 'One')], view({ sort: 'title' }));
  assert.equal(byTitle[0].columns[0].shown[0].id, 'z-title');
  const filtered = milestoneLanes(cards, [ms('m-1', 'One'), ms('m-2', 'Two')], view({ type: ['bug'] }));
  assert.deepEqual(filtered.map((l) => l.key), ['m-2']);
});

test('AT-11 a card whose milestone is not in the list goes in No milestone; queued cards keep the queue order', () => {
  const cards = [card({ id: 'x', milestone: 'm-gone' }), card({ id: 'q1', milestone: 'm-1' }), card({ id: 'q2', milestone: 'm-1' })];
  const lanes = milestoneLanes(cards, [ms('m-1', 'One')], view(), ['q2', 'q1']);
  assert.deepEqual(lanes.map((l) => l.key), ['m-1', NO_MILESTONE_LANE]);
  assert.deepEqual(lanes[0].columns.find((c) => c.stage === 'queued')!.shown.map((c) => c.id), ['q2', 'q1']);
});

test('AT-16 the due date reads as a date, marked overdue once passed while the milestone is open', async () => {
  const { dueText, formatDate } = await import('../ui/src/lib/milestones.ts');
  assert.equal(formatDate('2027-01-15'), '15 Jan 2027');
  assert.deepEqual(dueText({ due: '2027-01-15', status: 'open' }, '2026-12-04'), { text: 'due 15 Jan 2027', overdue: false });
  assert.deepEqual(dueText({ due: '2027-01-15', status: 'open' }, '2027-01-15'), { text: 'due 15 Jan 2027', overdue: false });
  assert.deepEqual(dueText({ due: '2026-11-01', status: 'open' }, '2026-12-04'), { text: 'overdue, was due 1 Nov 2026', overdue: true });
  assert.deepEqual(dueText({ due: '2026-11-01', status: 'closed' }, '2026-12-04'), { text: 'due 1 Nov 2026', overdue: false });
  assert.equal(dueText({ status: 'open' }), undefined);
});

test('New milestone needs a title and takes an optional real date; New epic needs no parent', async () => {
  const { emptyForm, formTouched, validateNewBead } = await import('../ui/src/lib/views.ts');
  const check = (type: string, more: object) => {
    const v = validateNewBead({ ...emptyForm(type), ...more });
    return 'ok' in v ? v.ok : Object.keys(v.errors);
  };
  assert.deepEqual(check('milestone', { title: 'MVP' }), { title: 'MVP', type: 'milestone', priority: 2 });
  assert.deepEqual(check('milestone', { title: 'MVP', due: '2027-01-15' }), { title: 'MVP', type: 'milestone', priority: 2, due: '2027-01-15' });
  assert.deepEqual(check('milestone', { title: '  ' }), ['title']);
  assert.deepEqual(check('milestone', { title: 'x'.repeat(61) }), ['title']);
  assert.deepEqual(check('milestone', { title: 'MVP', due: '2027-02-30' }), ['due']);
  assert.deepEqual(check('epic', { title: 'Reports' }), { title: 'Reports', type: 'epic', priority: 2 });
  assert.equal(formTouched(emptyForm('epic'), 'epic'), false);
});

test('AT-16 Add beads offers open beads not in it, filtered, grouped by epic with no epic last; closed ones when asked for', async () => {
  const { addCandidates } = await import('../ui/src/lib/containers.ts');
  const cards = [
    card({ id: 'in', milestone: 'm-1', parent: 'e-a' }),
    card({ id: 'closed', status: 'closed', parent: 'e-a' }),
    card({ id: 'loose', title: 'Loose end' }),
    card({ id: 'b2', parent: 'e-b', priority: 3 }),
    card({ id: 'b1', parent: 'e-b', priority: 1, milestone: 'm-2' }),
    card({ id: 'a1', parent: 'e-a', title: 'Fix the login' }),
  ];
  assert.deepEqual(
    addCandidates(cards, 'milestone', 'm-1').map((g) => [g.epic, g.cards.map((c) => c.id)]),
    [['e-a', ['a1']], ['e-b', ['b1', 'b2']], [undefined, ['loose']]],
  );
  assert.deepEqual(addCandidates(cards, 'milestone', 'm-1', 'LOGIN').map((g) => g.cards.map((c) => c.id)), [['a1']]);
  assert.deepEqual(addCandidates(cards, 'epic', 'e-a').map((g) => g.epic), ['e-b', undefined]);
  assert.deepEqual(addCandidates(cards, 'epic', 'e-b', '', true).flatMap((g) => g.cards.map((c) => c.id)), ['a1', 'closed', 'in', 'loose']);
  const ids = (...a: Parameters<typeof addCandidates>) => addCandidates(...a).flatMap((g) => g.cards.map((c) => c.id));
  assert.deepEqual(ids(cards, 'epic', 'e-b', 'LOGIN', false, ['closed', 'gone']), ['a1', 'closed'], 'a ticked bead stays in the list');
});

test('the parents an epic can have: open epics, not itself and none under it, and the one it has', async () => {
  const { parentOptions } = await import('../ui/src/lib/containers.ts');
  const epic = (id: string, o: object = {}) => ({ id, title: id, priority: 2, status: 'open', total: 0, subEpics: 0, counts: { closed: 0, inProgress: 0, ready: 0, blocked: 0 }, children: [], ...o });
  const all = [epic('top'), epic('mid', { parent: 'top' }), epic('low', { parent: 'mid' }), epic('done', { status: 'closed' }), epic('other')];
  const ids = (...a: Parameters<typeof parentOptions>) => parentOptions(...a).map((e) => e.id);
  assert.deepEqual(ids(all, { type: 'epic' }), ['top', 'mid', 'low', 'other']);
  assert.deepEqual(ids(all, { id: 'mid', type: 'epic' }, 'top'), ['top', 'other']);
  assert.deepEqual(ids(all, { id: 't-1', type: 'task' }, 'done'), ['top', 'mid', 'low', 'done', 'other']);
});
