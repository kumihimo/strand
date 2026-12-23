import { test } from 'node:test';
import assert from 'node:assert/strict';
import { localMinute } from '../ui/src/lib/date.ts';
import type { TerminalInfo } from '../src/host/terminal-api.ts';
import { chatTerminal, liveChats, releaseQuestion, resumeOptions } from '../ui/src/lib/chat.ts';
import { liveBeadIds, sessionRows } from '../ui/src/lib/terminal.ts';

const term = (o: Partial<TerminalInfo>): TerminalInfo => ({ id: 't-1', beadId: 'chat:e-1', chat: 'e-1', mode: 'start', startedAt: '2026-12-07T10:00:00.000Z', ...o });
const exited = { code: 0, at: '2026-12-07T11:00:00.000Z' };

test('liveChats: scopes with a live terminal; a bead terminal is no chat', () => {
  const ts = [term({}), term({ id: 't-2', beadId: 'chat:workspace', chat: 'workspace', exited }), term({ id: 't-3', beadId: 'e-2', chat: undefined })];
  assert.deepEqual([...liveChats(ts)], ['e-1']);
  assert.ok(!liveBeadIds(ts).has('e-1'), 'the epic itself has no live session');
});

test('chatTerminal: the live one first, else the last ended one that is not hidden', () => {
  const old = term({ id: 't-old', exited });
  const last = term({ id: 't-last', startedAt: '2026-12-07T12:00:00.000Z', exited });
  assert.equal(chatTerminal([last, old, term({ id: 't-live', startedAt: '2026-12-07T09:00:00.000Z' })], 'e-1', new Set())!.id, 't-live');
  assert.equal(chatTerminal([old, last], 'e-1', new Set())!.id, 't-last');
  assert.equal(chatTerminal([last], 'e-1', new Set(['t-last'])), undefined);
  assert.equal(chatTerminal([last], 'workspace', new Set()), undefined);
});

test('resumeOptions keeps the order and marks a session with no end', () => {
  const s = { sessionId: 'abcdef12-0000-4000-8000-000000000000', startedAt: '2026-12-07T10:05:00.000Z' };
  assert.deepEqual(resumeOptions([{ ...s, endedAt: 'x' }, s]).map((r) => r.label), [`${localMinute(s.startedAt)} · abcdef12`, `${localMinute(s.startedAt)} · abcdef12 (live elsewhere)`]);
});

test('releaseQuestion says so when a session looks live elsewhere', () => {
  const s = { endedAt: '2026-12-07T11:00:00.000Z' };
  assert.doesNotMatch(releaseQuestion([s]).text, /outside the cockpit/);
  assert.match(releaseQuestion([s, {}]).text, /still be running outside the cockpit/);
});

test('sessionRows: a chat row carries its scope, and its epic\'s title when a card has it', () => {
  const { live } = sessionRows([term({})], [{ id: 'e-1', title: 'Orders' }], Date.parse('2026-12-07T10:00:10.000Z'));
  assert.deepEqual([live[0]!.chat, live[0]!.title], ['e-1', 'Orders']);
});
