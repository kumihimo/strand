// The review of a bead in the text UI: what is asked before one starts, and what is shown.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BeadDetail } from '../src/cockpit/model.ts';
import { tierLines, type ReviewView } from '../src/core/review.ts';
import { BINDINGS, TABS, initialState, update, type Effect, type Event, type Opened, type State } from '../src/tui/state.ts';
import { createSource } from '../src/tui/source.ts';
import { lineText, width } from '../src/tui/text.ts';
import { render } from '../src/tui/views.ts';
import { ID, finding, reviewRig } from './fixtures/review-rig.ts';

const opened = (review: ReviewView | undefined): Opened => ({
  detail: {
    id: 'x-1', title: 'A bead', status: 'in_progress', stage: 'review', type: review ? 'task' : 'epic', priority: 1, labels: [], blockedBy: [], criteria: [], specProblems: [], sessions: [], comments: [],
    relations: { children: [], blockedBy: [], blockers: [], blocks: [], related: [], discoveredFrom: [], spawned: [] }, specFormat: 'checklist', version: 'v1', editable: true, criteriaChanged: false,
  } as unknown as BeadDetail,
  terminals: [],
  ...(review ? { review } : {}),
});

function tui(review: ReviewView | undefined, cols = 80) {
  let s: State = { ...initialState(cols, 40), loading: false, bead: { id: 'x-1', tab: 'story', top: 0 } };
  const effects: Effect[] = [];
  const send = (...es: Event[]) => {
    for (const e of es) {
      const step = update(s, e);
      s = step.state;
      effects.push(...step.effects);
    }
  };
  send({ type: 'opened', id: 'x-1', opened: opened(review) }, { type: 'painted' });
  return {
    effects,
    keys: (...names: string[]) => names.forEach((name) => send({ type: 'key', key: { name } }, { type: 'painted' })),
    state: () => s,
    lines: () => render(s).lines.map(lineText),
    screen: () => render(s).lines.map(lineText).join('\n').replace(/\s+/g, ' '),
  };
}

const SHA = 'a'.repeat(40);

test('AT-1 AT-2 v chooses a tier, says what it runs and that it costs more, and only y starts it', () => {
  const t = tui({ tier: 'none', head: SHA });
  t.keys('v');
  assert.equal(t.state().bead!.tab, 'review');
  assert.match(t.screen(), /None Standard Deep/);
  t.keys('down', 'down', 'enter');
  assert.deepEqual(t.effects, []);
  for (const l of tierLines('deep')) assert.ok(t.screen().includes(l), l);
  t.keys('enter', 'n');
  assert.deepEqual(t.effects, []);
  t.keys('v', 'down', 'enter', 'y');
  assert.deepEqual(t.effects, [{ do: 'review', id: 'x-1', act: { start: 'standard' } }]);
  assert.match(t.screen(), /Starting the review\.\.\./);
});

test('AT-1 None is saved without a question, and an epic has no review', () => {
  const t = tui({ tier: 'deep', head: SHA });
  t.keys('v', 'up', 'up', 'enter');
  assert.deepEqual(t.effects, [{ do: 'review', id: 'x-1', act: { set: 'none' } }]);
  const e = tui(undefined);
  e.keys('v');
  assert.match(e.screen(), /Only a bead with a branch of its own can be reviewed/);
  assert.equal(e.state().over, undefined);
});

test('AT-8 a running review shows its agents, and v stops it after a yes', () => {
  const t = tui({ tier: 'standard', run: { run: 'r', state: 'running', tier: 'standard', head: SHA, startedAt: '2026-01-01T00:00:00.000Z', usd: 0, specialists: [{ key: 'bugs', state: 'done' }, { key: 'security', state: 'running' }] } });
  t.keys('shift-tab');
  assert.match(t.screen(), /A Standard review of commit aaaaaaaa is running\. Specialists at work: 1 of 2 done\..*Bugs: Done Security: At work/);
  t.keys('v', 'n');
  assert.deepEqual(t.effects, []);
  t.keys('v', 'y');
  assert.deepEqual(t.effects, [{ do: 'review', id: 'x-1', act: 'stop' }]);
});

test('the tabs fit the smallest terminal, and the keys page has v', () => {
  const t = tui({ tier: 'none' }, 40);
  const tabs = t.lines().find((l) => l.includes('Criteria'))!;
  assert.ok(width(tabs.trimEnd()) <= 40 && tabs.includes('Review'), tabs);
  assert.equal(TABS.at(-1), 'review');
  assert.ok(BINDINGS.some((b) => b.command === 'review' && b.keys.join() === 'v'));
});

test('AT-1 AT-5 the source starts a review with the commit of the forge, and reads it back', async () => {
  const r = reviewRig({ plan: { bugs: { answer: { findings: [finding()] } } } });
  const started: unknown[][] = [];
  const model = { invalidate() {}, pullHead: async () => r.head, detail: async () => ({ id: ID, type: 'task' }) };
  const host = { list: async () => [], host: async () => ({}), close() {} };
  const source = createSource(r.ctx, host as never, model as never, { start: async (...a: unknown[]) => void started.push(a), close: async () => {} } as never);
  assert.deepEqual(await source.run({ do: 'review', id: ID, act: { set: 'deep' } }), { type: 'done', text: 'Tier: Deep.' });
  assert.deepEqual(started, []);
  assert.deepEqual(await source.run({ do: 'review', id: ID, act: { start: 'deep' } }), { type: 'done', text: 'The review is running. It stops when you quit.' });
  assert.deepEqual(started, [[ID, 'deep', r.head]]);
  assert.deepEqual(await source.run({ do: 'review', id: ID, act: 'stop' }), { type: 'failed', text: 'No review of this bead is running.' });
  await r.review();
  const o = await source.open(ID);
  assert.equal(o.review!.result!.findings[0]!.title, 'Reads past the end');
  assert.equal(o.review!.head, r.head);
});
