// What is told on the desktop, and in which words (ADR 0059).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { beadInView, eventsOf, noticeOf, type NoticeEvent, type NoticeFacts } from '../src/core/notices.ts';

const card = (o: Partial<NoticeFacts['cards'][number]> = {}) => ({ id: 'sub-a1', title: 'Export orders', type: 'feature', status: 'in_progress', stage: 'build' as const, held: false, awaitingApproval: false, ciUnknown: false, ...o });
const facts = (o: Partial<NoticeFacts> = {}): NoticeFacts => ({ cards: [card()], pulls: [], asked: new Set(), sessions: [], reviews: [], refused: new Map(), specOf: () => 'h1', ...o });
const PR = { owner: 'acme', repo: 'app', number: 7 };
const pull = (state: 'success' | 'failure' | 'pending' | undefined, sha = 's1', old?: true) => ({ id: 'sub-a1', pull: { headSha: sha }, ...(state ? { checks: { state } } : {}), ...(old ? { old } : {}) });
const kinds = (f: NoticeFacts) => eventsOf(f).map((e) => e.what);
const keys = (f: NoticeFacts) => eventsOf(f).map((e) => e.key);
const event = (o: Partial<NoticeEvent> = {}): NoticeEvent => ({ id: 'sub-a1', title: 'Export orders', what: 'approval', key: 'k', ...o });

test('AT-1 a spec that waits for approval is told, not one on hold, closed or of an epic', () => {
  const waits = { stage: 'specify' as const, awaitingApproval: true };
  assert.deepEqual(kinds(facts({ cards: [card(waits)] })), ['approval']);
  for (const o of [{ held: true }, { type: 'epic' }, { type: 'milestone' }, { awaitingApproval: false }, { status: 'closed' }]) assert.deepEqual(kinds(facts({ cards: [card({ ...waits, ...o })] })), [], JSON.stringify(o));
});

test('AT-4 a spec that was sent back is told again once it has changed, and not again with each later edit', () => {
  const cards = [card({ stage: 'specify', awaitingApproval: true })];
  const at = (now: string, spec?: string, request = 'r1') => keys(facts({ cards, refused: new Map(spec ? [['sub-a1', { spec, request }]] : []), specOf: () => now }));
  const first = at('h1');
  assert.deepEqual(at('h2'), first, 'an edit alone');
  assert.deepEqual(at('h2', 'h2'), [], 'sent back, not changed yet');
  const second = at('h3', 'h2');
  assert.notDeepEqual(second, first);
  assert.deepEqual(at('h4', 'h2'), second);
  assert.notDeepEqual(at('h4', 'h2', 'r2'), second, 'sent back once more, with the same text');
});

test('AT-1 AT-4 failed CI is told once for each commit, and only on the word of a forge that answers', () => {
  const f = (p: ReturnType<typeof pull>) => facts({ pulls: [p], asked: new Set(['sub-a1']) });
  assert.deepEqual(kinds(f(pull('failure'))), ['ci']);
  assert.deepEqual(keys(f(pull('failure'))), keys(f(pull('failure'))));
  assert.notDeepEqual(keys(f(pull('failure', 's2'))), keys(f(pull('failure'))));
  for (const p of [pull('pending'), pull('success'), pull(undefined), pull('failure', 's1', true)]) assert.deepEqual(kinds(f(p)), []);
});

test('AT-1 a failed session and a failed agent review are told, each once', () => {
  const session = { sessionId: 'x', beadId: 'sub-a1', failedAt: 't1' };
  assert.deepEqual(kinds(facts({ sessions: [session] })), ['session']);
  assert.notDeepEqual(keys(facts({ sessions: [{ ...session, failedAt: 't2' }] })), keys(facts({ sessions: [session] })));
  assert.deepEqual(kinds(facts({ sessions: [{ ...session, beadId: 'gone-1' }] })), []);
  assert.deepEqual(eventsOf(facts({ cards: [card({ status: 'closed' })], sessions: [session] })).map((e) => e.closed), [true]);
  const run = (state: 'running' | 'failed' | 'stopped') => ({ id: 'sub-a1', run: { run: 'r1', state } });
  assert.deepEqual(kinds(facts({ reviews: [run('failed')] })), ['agents']);
  assert.deepEqual(kinds(facts({ reviews: [run('stopped')] })), []);
});

test('AT-1 a bead is ready for review when its column says so and its CI is known', () => {
  const cards = [card({ stage: 'review', pr: PR })];
  const asked = new Set(['sub-a1']);
  assert.deepEqual(kinds(facts({ cards, pulls: [pull('success')], asked })), ['review']);
  assert.notDeepEqual(keys(facts({ cards, pulls: [pull('success', 's2')], asked })), keys(facts({ cards, pulls: [pull('success')], asked })));
  assert.deepEqual(kinds(facts({ cards: [card({ stage: 'review', pr: PR, ciUnknown: true })], pulls: [pull(undefined)], asked })), [], 'CI not known yet');
  assert.deepEqual(kinds(facts({ cards, pulls: [pull('success', 's1', true)], asked })), [], 'an old answer');
  assert.deepEqual(kinds(facts({ cards, asked })), [], 'the forge did not answer');
  assert.deepEqual(kinds(facts({ cards: [card({ stage: 'review', pr: PR, ciUnknown: true })] })), ['review'], 'no forge to ask');
  assert.deepEqual(kinds(facts({ cards: [card({ stage: 'review', pr: PR, held: true })], pulls: [pull('success')], asked })), []);
  assert.deepEqual(kinds(facts({ cards: [card({ stage: 'verify', pr: PR })], pulls: [pull('pending')], asked })), []);
});

test('AT-1 a notification has the id and the title under fixed words', () => {
  const heads = { approval: 'Waits for your approval', ci: 'CI failed', session: 'Session failed', agents: 'Agent review failed', review: 'Ready for review' } as const;
  for (const [what, title] of Object.entries(heads)) assert.deepEqual(noticeOf([event({ what: what as NoticeEvent['what'] })], 'win32'), { title, body: 'sub-a1 Export orders', id: 'sub-a1' });
});

test('AT-4 several become one, each bead on one line, a failure before the rest', () => {
  const n = noticeOf([event({ what: 'review' }), event({ what: 'ci' }), event({ id: 'sub-b2', title: 'Second' })], 'darwin');
  assert.deepEqual(n, { title: '2 beads need you', body: 'CI failed: sub-a1 Export orders\nWaits for your approval: sub-b2 Second' });
  assert.deepEqual(noticeOf([event({ what: 'review' }), event({ what: 'ci' })], 'darwin').title, 'CI failed', 'one bead is one');
  const many = noticeOf(Array.from({ length: 9 }, (_, i) => event({ id: `sub-${i}` })), 'darwin');
  assert.equal(many.title, '9 beads need you');
  assert.deepEqual([many.body.split('\n').length, many.body.split('\n').at(-1)], [5, 'and 5 more']);
});

test('AT-7 a title is one clean line of bounded length, and no markup on Linux', () => {
  const nasty = `<b>Pay</b>\n\u202eevil\u0007 <a href="x">${'long '.repeat(60)}`;
  const { body } = noticeOf([event({ title: nasty })], 'linux');
  assert.doesNotMatch(body, /[<>\n\u202e\u0007]/);
  assert.ok(body.length < 100, String(body.length));
  assert.match(noticeOf([event({ title: 'a < b & c' })], 'win32').body, /a < b & c/);
  assert.equal(noticeOf([event({ title: 'R&D &lt;b&gt;' })], 'linux').body, 'sub-a1 R＆D ＆lt;b＆gt;');
  assert.equal(noticeOf([event({ title: '\u200b' })], 'linux').body, 'sub-a1');
});

test('AT-7 nothing but the id and the title of a bead gets into a notification', () => {
  const secret = 'SECRET';
  const extra = { description: secret, acceptance_criteria: secret, notes: secret, design: secret, branch: secret, labels: [secret] };
  const f = facts({
    cards: [{ ...card({ stage: 'review', awaitingApproval: true, pr: { ...PR, repo: secret } as never }), ...extra }],
    pulls: [{ ...pull('failure'), checks: { state: 'failure', failed: [secret] }, pull: { headSha: 's', author: secret, headRef: secret } } as never],
    asked: new Set(['sub-a1']),
    sessions: [{ sessionId: secret, beadId: 'sub-a1', failedAt: 't', transcriptPath: secret } as never],
    reviews: [{ id: 'sub-a1', run: { run: secret, state: 'failed', why: secret } } as never],
    specOf: () => secret,
  });
  const all = eventsOf(f);
  assert.equal(all.length, 5);
  for (const e of [all, ...all.map((x) => [x])]) assert.doesNotMatch(JSON.stringify(noticeOf(e, 'linux')), /SECRET/);
});

test('AT-4 the bead in view is the one in the drawer of a focused window, unless the drawer is hidden', () => {
  const url = 'http://127.0.0.1:1/#/epics/sub-e?bead=sub-a1';
  assert.equal(beadInView({ focused: true, url, hidden: false }), 'sub-a1');
  assert.equal(beadInView({ focused: false, url, hidden: false }), undefined);
  assert.equal(beadInView({ focused: true, url, hidden: true }), undefined);
  assert.equal(beadInView({ focused: true, url: 'http://127.0.0.1:1/#/board', hidden: false }), undefined);
  assert.equal(beadInView({ focused: true, url: '', hidden: false }), undefined);
});
