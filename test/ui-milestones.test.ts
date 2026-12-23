import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import type { BeadCard, MilestoneRef } from '../src/cockpit/model.ts';
import { DEFAULT_VIEW, type ViewState } from '../ui/src/lib/filter.ts';
import { EPIC_COLOURS } from '../src/core/epic-colour.ts';
import { epicColour, epicFill, milestoneLanes, NO_MILESTONE_LANE } from '../ui/src/lib/lanes.ts';
import { tokenBlock } from './fixtures/oklch.ts';

const card = (o: Partial<BeadCard>): BeadCard => ({
  id: 'b-1', title: 't', type: 'task', priority: 2, status: 'open', stage: 'backlog',
  ready: false, blockedBy: [], live: false, needsYou: false, held: false, awaitingApproval: false, ciUnknown: false, labels: [], context: [], ...o,
});
const view = (o: Partial<ViewState> = {}): ViewState => ({ ...DEFAULT_VIEW, ...o });
const ms = (id: string, title: string, o: Partial<MilestoneRef> = {}): MilestoneRef => ({ id, title, status: 'open', priority: 2, ...o });

test('AT-10 an epic with no choice gets the same palette colour every time, from its id; no epic gets none', () => {
  const a = epicColour({ id: 'demo-2rv' });
  assert.equal(a, epicColour({ id: 'demo-2rv' }));
  assert.match(a!, /^var\(--epic-[1-8]\)$/);
  assert.equal(epicColour(undefined), undefined);
  // What each id got before colours could be chosen.
  assert.deepEqual(['e-1', 'e-2', 'demo-abc'].map((id) => epicColour({ id })), ['var(--epic-2)', 'var(--epic-3)', 'var(--epic-1)']);
  const seen = new Set(['a7k', 'b2m', 'c9x', 'd4q', 'f1z', 'g8w', 'h3t', 'j6n', 'k5v', 'm0r'].map((x) => epicColour({ id: `demo-${x}` })));
  assert.ok(seen.size >= 5, `ten epics spread over the palette, got ${seen.size} colours`);
});

test('AT-2 a chosen colour wins over the id; a value that is no colour never reaches a style', () => {
  assert.deepEqual(EPIC_COLOURS.map((colour) => epicColour({ id: 'e-1', colour })), EPIC_COLOURS.map((_, i) => `var(--epic-${i + 1})`));
  assert.deepEqual(EPIC_COLOURS.map((colour) => epicFill({ id: 'e-1', colour })), EPIC_COLOURS.map((_, i) => `var(--epic-${i + 1}-fill)`));
  assert.equal(epicColour({ id: 'e-1', colour: 'red);x:url(' as never }), epicColour({ id: 'e-1' }));
  assert.equal(epicFill(undefined), undefined);
});

test('AT-10 every epic colour and its fill are tokens defined in every theme that changes them', () => {
  const css = readFileSync(new URL('../ui/src/index.css', import.meta.url), 'utf8');
  EPIC_COLOURS.forEach((_, i) => {
    for (const sel of [':root', '.dark']) assert.match(tokenBlock(css, sel)[`--epic-${i + 1}`] ?? '', /^oklch\(/, `${sel} --epic-${i + 1}`);
    for (const sel of [':root', '.dark', '.contrast']) assert.match(tokenBlock(css, sel)[`--epic-${i + 1}-fill`] ?? '', /^oklch\(/, `${sel} --epic-${i + 1}-fill`);
  });
});

test('AT-5 only EpicDot, the card and the tree draw an epic colour, all from epicColour', () => {
  const ui = new URL('../ui/src/', import.meta.url);
  const using = readdirSync(ui, { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.tsx?$/.test(f) && /epicColour\(|epicFill\(|--epic-/.test(readFileSync(new URL(f.replaceAll('\\', '/'), ui), 'utf8')))
    .map((f) => f.replaceAll('\\', '/'));
  assert.deepEqual(using.sort(), ['components/Card.tsx', 'components/EpicDot.tsx', 'components/TreeCanvas.tsx', 'lib/lanes.ts']);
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
  assert.deepEqual(check('epic', { title: 'Reports', colour: 'teal' }), { title: 'Reports', type: 'epic', priority: 2, colour: 'teal' });
  assert.deepEqual(check('feature', { title: 'Report', parent: 'e-1', colour: 'teal' }), { title: 'Report', type: 'feature', priority: 2, parent: 'e-1' }, 'the type changed after the choice');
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
