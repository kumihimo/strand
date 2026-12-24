import { test } from 'node:test';
import assert from 'node:assert/strict';
import { knownLocale, localMinute, shortDate } from '../ui/src/lib/date.ts';
import { columnsFor, extraPills, newsLabels, newsNote, SESSION_LEGEND, sessionLight, stageLabel, statusPill, wipState } from '../ui/src/lib/format.ts';
import type { BeadCard } from '../src/cockpit/model.ts';

const card = (o: Partial<BeadCard>): BeadCard => ({
  id: 'b-1', title: 't', type: 'task', priority: 2, status: 'open', stage: 'backlog',
  ready: false, blockedBy: [], live: false, needsYou: false, held: false, awaitingApproval: false, ciUnknown: false, labels: [], context: [], ...o,
});

test('sessionLight: one light per card, waiting wins over working', () => {
  assert.equal(sessionLight(card({})), undefined);
  assert.deepEqual(sessionLight(card({ live: true })), { state: 'working', label: 'Session live' });
  assert.deepEqual(sessionLight(card({}), true), { state: 'working', label: 'Session live, terminal open here' });
  assert.deepEqual(sessionLight(card({ live: true, needsYou: true }), true), { state: 'waiting', label: 'Claude needs you' });
  // The model never sets needsYou without a live session, but the light does not depend on that.
  assert.deepEqual(sessionLight(card({ needsYou: true })), { state: 'waiting', label: 'Claude needs you' });
  assert.deepEqual(SESSION_LEGEND.map((l) => l.state), ['working', 'waiting']);
});

test('stageLabel names all six stages', () => {
  assert.deepEqual(
    (['backlog', 'specify', 'build', 'verify', 'review', 'done'] as const).map(stageLabel),
    ['Backlog', 'Specify', 'Build', 'Verify', 'Review', 'Done'],
  );
});

test('columnsFor groups by stage, sorted by priority then id', () => {
  const cols = columnsFor([
    card({ id: 'b-3', stage: 'build', priority: 2 }),
    card({ id: 'b-2', stage: 'build', priority: 1 }),
    card({ id: 'b-1', stage: 'build', priority: 2 }),
    card({ id: 'b-9', stage: 'done', priority: 3 }),
    card({ id: 'b-8', stage: 'done', priority: 0 }),
  ]);
  assert.deepEqual(cols.build.map((c) => c.id), ['b-2', 'b-1', 'b-3']);
  assert.deepEqual(cols.done.map((c) => c.id), ['b-8', 'b-9']);
  assert.deepEqual(Object.keys(cols), ['backlog', 'queued', 'specify', 'build', 'verify', 'review', 'done']);
  assert.deepEqual(cols.backlog, []);
});

test('columnsFor does not mutate its input', () => {
  const input = [card({ id: 'b-2', priority: 2 }), card({ id: 'b-1', priority: 1 })];
  columnsFor(input);
  assert.equal(input[0].id, 'b-2');
});

test('wipState is full at or above the limit', () => {
  assert.equal(wipState(2, 3), 'ok');
  assert.equal(wipState(3, 3), 'full');
  assert.equal(wipState(4, 3), 'full');
  assert.equal(wipState(0, 0), 'full');
});

test('statusPill: closed, on hold, blocked, Awaiting approval, ready, in progress', () => {
  assert.equal(statusPill(card({ status: 'closed' })), 'Closed');
  assert.equal(statusPill(card({ stage: 'done' })), 'Closed');
  assert.equal(statusPill(card({ held: true, status: 'blocked' })), 'On hold');
  assert.equal(statusPill(card({ held: true, status: 'deferred', blockedBy: ['b-2'] })), 'On hold');
  assert.equal(statusPill(card({ blockedBy: ['b-2'] })), 'Blocked');
  assert.equal(statusPill(card({ awaitingApproval: true, status: 'in_progress', stage: 'specify' })), 'Awaiting approval');
  assert.equal(statusPill(card({ awaitingApproval: true, blockedBy: ['b-2'] })), 'Blocked');
  assert.equal(statusPill(card({ awaitingApproval: true, status: 'closed' })), 'Closed');
  assert.equal(statusPill(card({ ready: true })), 'Ready');
  assert.equal(statusPill(card({ status: 'in_progress' })), 'In progress');
  assert.equal(statusPill(card({ blockedBy: ['b-2'], ready: true })), 'Blocked');
});

test('extraPills: CI unknown shows only when the card says so', () => {
  assert.deepEqual(extraPills(card({})), []);
  assert.deepEqual(extraPills(card({ ciUnknown: true })).map((p) => p.label), ['CI unknown']);
});

import { DETAIL_TABS, EDIT_TABS, LEAVE_DRAFT, beadHref, epicHref, leavesDraft, leavesPage, milestoneHref, parseRoute, routeHref, sectionHref, tabLeavesDraft, viewHref, type Route } from '../ui/src/lib/route.ts';
import { SETTINGS_SECTIONS } from '../ui/src/lib/settings.ts';
import { errorFromResponse, SESSION_EXPIRED } from '../ui/src/lib/errors.ts';

test('tabLeavesDraft: leaving Story, Criteria or Spec for another tab with an unsaved draft asks; moving among them does not', () => {
  for (const from of ['story', 'criteria', 'spec']) {
    assert.equal(tabLeavesDraft(true, from, 'activity'), true);
    assert.equal(tabLeavesDraft(true, from, 'artefacts'), true);
    assert.equal(tabLeavesDraft(true, from, 'files'), true);
    for (const to of ['story', 'criteria', 'spec']) assert.equal(tabLeavesDraft(true, from, to), false);
    assert.equal(tabLeavesDraft(false, from, 'activity'), false);
  }
  assert.equal(tabLeavesDraft(true, 'activity', 'spec'), false);
});

test('DETAIL_TABS: Story, Criteria, Spec, Activity, Artefacts, Files, Review; Edit shows on the first three', () => {
  assert.deepEqual(DETAIL_TABS.map(([, label]) => label), ['Story', 'Criteria', 'Spec', 'Activity', 'Artefacts', 'Files', 'Review']);
  assert.deepEqual(DETAIL_TABS.filter(([k]) => EDIT_TABS.has(k)).map(([k]) => k), ['story', 'criteria', 'spec']);
});

test('leavesPage: another page leaves a form on the page; a bead or another item does not', () => {
  assert.equal(leavesPage(true, '#/milestones', '#/board'), true);
  assert.equal(leavesPage(true, '#/settings?bead=b-1', '#/epics?bead=b-1'), true);
  assert.equal(leavesPage(true, '#/milestones', '#/milestones/m-1?bead=b-1'), false);
  assert.equal(leavesPage(true, '#/settings', '#/settings/appearance?bead=b-1'), false, 'the first section, by its name');
  assert.equal(leavesPage(true, '#/setup', '#/settings/tools'), false);
  assert.equal(leavesPage(true, '#/settings/workspace', '#/settings/tools'), true, 'another section');
  assert.equal(leavesPage(true, '#/settings/workspace', '#/settings'), true);
  assert.equal(leavesPage(true, '#/settings/workspace', '#/settings/workspace?bead=b-1'), false);
  assert.equal(leavesPage(false, '#/milestones', '#/board'), false);
});

test('AT-5 leavesDraft: closing the bead or showing another one leaves the draft; another page does not', () => {
  assert.equal(leavesDraft(true, '#/board?bead=b-1', '#/board'), true);
  assert.equal(leavesDraft(true, '#/epics/e-1?bead=b-1', '#/epics/e-1?bead=b-2'), true);
  assert.equal(leavesDraft(true, '#/epics?bead=b-1', '#/milestones'), true);
  assert.equal(leavesDraft(true, '#/epics?bead=b-1', '#/milestones?bead=b-1'), false);
  assert.equal(leavesDraft(true, '#/epics/e-1?bead=b-1', '#/epics/e-2?bead=b-1'), false);
  assert.equal(leavesDraft(true, '#/board/b-1', '#/board?bead=b-1'), false);
  assert.equal(leavesDraft(false, '#/board?bead=b-1', '#/epics'), false);
});

test('parseRoute handles each route', () => {
  assert.deepEqual(parseRoute('#/board'), { view: 'board' });
  assert.deepEqual(parseRoute('#/board/b-1'), { view: 'board', beadId: 'b-1' });
  assert.deepEqual(parseRoute('#/epics'), { view: 'epics' });
  assert.deepEqual(parseRoute('#/milestones'), { view: 'milestones' });
  assert.deepEqual(parseRoute('#/epics/demo-e1'), { view: 'epics', epicId: 'demo-e1' });
});

test('parseRoute: epic ids decode, empty id selects nothing, and Settings has no section it does not know', () => {
  assert.deepEqual(parseRoute('#/epics/a%2Fb'), { view: 'epics', epicId: 'a/b' });
  assert.deepEqual(parseRoute('#/epics/'), { view: 'epics' });
  assert.deepEqual(parseRoute('#/epics/%E0%A4%A'), { view: 'epics', epicId: '%E0%A4%A' });
  assert.deepEqual(parseRoute('#/settings/x'), { view: 'settings' });
});

const ODD_IDS = ['demo-1', 'demo-a3f8.1', 'odd id/with#chars', 'a?bead=b&c+d%20'];

test('AT-1 the section of Settings is in the address, with the open bead', () => {
  for (const { id: section } of SETTINGS_SECTIONS) {
    assert.deepEqual(parseRoute(`#/settings/${section}?bead=b-1`), { view: 'settings', section, beadId: 'b-1' });
    assert.deepEqual(parseRoute(routeHref({ view: 'settings', section })), { view: 'settings', section });
    assert.equal(sectionHref({ view: 'epics', epicId: 'e-1', beadId: 'b-1' }, section), `#/settings/${section}?bead=b-1`);
  }
  for (const odd of ['#/settings', '#/settings/', '#/settings/nothing', '#/settings/toString']) assert.deepEqual(parseRoute(odd), { view: 'settings' }, odd);
  assert.equal(beadHref({ view: 'settings', section: 'git' }, 'b-1'), '#/settings/git?bead=b-1');
  assert.equal(viewHref({ view: 'settings', section: 'git' }, 'settings'), '#/settings');
});

test('AT-4 parseRoute: the page and the open bead are both in the address, on every page', () => {
  for (const view of ['board', 'epics', 'milestones', 'settings'] as const) {
    assert.deepEqual(parseRoute(`#/${view}?bead=b-1`), { view, beadId: 'b-1' });
    assert.deepEqual(parseRoute(`#/${view}`), { view });
  }
  assert.deepEqual(parseRoute('#/epics/e-1?bead=b-1'), { view: 'epics', epicId: 'e-1', beadId: 'b-1' });
  assert.deepEqual(parseRoute('#/milestones/m-1?bead=b-1'), { view: 'milestones', milestoneId: 'm-1', beadId: 'b-1' });
  assert.deepEqual(parseRoute('#/epics?bead='), { view: 'epics' });
  assert.deepEqual(parseRoute('#/epics?other=1'), { view: 'epics' });
});

test('AT-4 an old bead address still means the bead on the board', () => {
  assert.deepEqual(parseRoute('#/board/b-1'), { view: 'board', beadId: 'b-1' });
  assert.deepEqual(parseRoute('#/board/b-1?bead=b-2'), { view: 'board', beadId: 'b-2' });
});

test('AT-4 routeHref round-trips through parseRoute, with odd ids', () => {
  for (const id of ODD_IDS) {
    const routes: Route[] = [
      { view: 'settings', beadId: id },
      { view: 'board', beadId: id },
      { view: 'epics', epicId: id },
      { view: 'epics', epicId: id, beadId: id },
      { view: 'milestones', milestoneId: id, beadId: id },
    ];
    for (const r of routes) assert.deepEqual(parseRoute(routeHref(r)), r);
  }
  assert.equal(routeHref({ view: 'board' }), '#/board');
});

test('beadHref opens or closes a bead on the page that is shown', () => {
  const on: Route = { view: 'epics', epicId: 'e-1' };
  assert.equal(beadHref(on, 'b-1'), '#/epics/e-1?bead=b-1');
  assert.equal(beadHref({ ...on, beadId: 'b-1' }, 'b-2'), '#/epics/e-1?bead=b-2');
  assert.equal(beadHref({ ...on, beadId: 'b-1' }, undefined), '#/epics/e-1');
});

test('AT-3 a move to another page, epic or milestone keeps the bead open', () => {
  const on: Route = { view: 'epics', epicId: 'e-1', beadId: 'b-1' };
  assert.equal(viewHref(on, 'board'), '#/board?bead=b-1');
  assert.equal(epicHref(on, 'e-2'), '#/epics/e-2?bead=b-1');
  assert.equal(milestoneHref(on, 'm-1'), '#/milestones/m-1?bead=b-1');
  assert.equal(viewHref({ view: 'board' }, 'epics'), '#/epics');
});

test('parseRoute: an address of a page that was removed opens the Board, with its bead', () => {
  for (const old of ['brief', 'review']) {
    assert.deepEqual(parseRoute(`#/${old}`), { view: 'board' });
    assert.deepEqual(parseRoute(`#/${old}?bead=b-1`), { view: 'board', beadId: 'b-1' });
    assert.deepEqual(parseRoute(`#/${old}/x`), { view: 'board' }, 'neither had a bead in its path');
    assert.equal(leavesDraft(true, `#/${old}?bead=b-1`, '#/board?bead=b-1'), false);
  }
});

test('parseRoute: unknown or empty hash is board, trailing slash too', () => {
  assert.deepEqual(parseRoute(''), { view: 'board' });
  assert.deepEqual(parseRoute('#/nope'), { view: 'board' });
  assert.deepEqual(parseRoute('#/board/'), { view: 'board' });
});

test('parseRoute: malformed percent-encoding falls back to the raw id', () => {
  assert.deepEqual(parseRoute('#/board/%E0%A4%A'), { view: 'board', beadId: '%E0%A4%A' });
  assert.deepEqual(parseRoute('#/board/a%20b'), { view: 'board', beadId: 'a b' });
});

test('errorFromResponse maps statuses and bodies', () => {
  const e401 = errorFromResponse(401, '{"error":"unauthorized"}');
  assert.equal(e401.status, 401);
  assert.equal(e401.message, SESSION_EXPIRED);
  assert.equal(errorFromResponse(409, '{"error":"no open gate"}').message, 'no open gate');
  assert.equal(errorFromResponse(500, '<html>oops').message, 'Something went wrong in Strand (500). Try again.');
  assert.equal(errorFromResponse(500, '{"error":5}').message, 'Something went wrong in Strand (500). Try again.');
  const net = errorFromResponse(0, 'fetch failed');
  assert.equal(net.status, 0);
  assert.match(net.message, /Strand does not answer\. Quit and reopen it\. Fetch failed\./);
});

/* ---------- dates ---------- */

/** Versions of the locale data differ in the kind of space before PM. */
const inPlace = (iso: string | undefined, locale: string, timeZone: string, now = '2026-06-15T12:00:00Z') => {
  const d = shortDate(iso, { locale, timeZone, now: new Date(now) });
  return d && { text: d.text, full: d.full.replace(/\s/g, ' ') };
};

test('a date is short and in the format of the reader; the full one has the year and the time', () => {
  const gb = inPlace('2026-03-04T15:05:00Z', 'en-GB', 'UTC')!;
  assert.equal(gb.text, '4 Mar');
  assert.match(gb.full, /^Wednesday,? 4 March 2026.* 15:05$/);
  const us = inPlace('2026-03-04T15:05:00Z', 'en-US', 'UTC')!;
  assert.equal(us.text, 'Mar 4');
  assert.match(us.full, /^Wednesday, March 4, 2026.* 3:05 PM$/);
  assert.match(inPlace('2026-03-04T15:05:00Z', 'de-DE', 'UTC')!.text, /^4\. März?$/);
});

test('a date has its year when that is not the current one', () => {
  assert.equal(inPlace('2025-12-22T10:00:00Z', 'en-GB', 'UTC')!.text, '22 Dec 2025');
  assert.equal(inPlace('2025-12-22T10:00:00Z', 'en-US', 'UTC')!.text, 'Dec 22, 2025');
  assert.equal(inPlace('2027-01-01T00:00:00Z', 'en-GB', 'UTC')!.text, '1 Jan 2027');
});

test('a date is the day it was where the reader is, and so is the year', () => {
  const late = '2026-03-04T23:30:00Z';
  assert.deepEqual(['America/New_York', 'UTC', 'Asia/Tokyo'].map((z) => inPlace(late, 'en-GB', z)!.text), ['4 Mar', '4 Mar', '5 Mar']);
  assert.match(inPlace(late, 'en-GB', 'Asia/Tokyo')!.full, /^Thursday,? 5 March 2026.* 08:30$/);
  const newYear = '2025-12-31T23:30:00Z';
  assert.equal(inPlace(newYear, 'en-GB', 'UTC')!.text, '31 Dec 2025');
  assert.equal(inPlace(newYear, 'en-GB', 'Asia/Tokyo')!.text, '1 Jan');
  // The current year is the one where the reader is, too.
  assert.equal(inPlace('2026-01-01T12:00:00Z', 'en-GB', 'America/New_York', '2026-01-01T03:00:00Z')!.text, '1 Jan 2026');
});

test('no date, or one that does not parse, is no text', () => {
  for (const iso of [undefined, '', 'soon', '2026-13-45T00:00:00Z']) assert.equal(shortDate(iso), undefined, String(iso));
});

test('by default a date is in the locale and time zone of the machine', () => {
  const now = new Date();
  assert.equal(shortDate(now.toISOString())!.text, now.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }));
});

test('a moment to the minute is in the time zone of the reader, year first', () => {
  const late = '2026-03-04T23:30:59.123Z';
  assert.deepEqual(['America/New_York', 'UTC', 'Asia/Tokyo'].map((z) => localMinute(late, z)), ['2026-03-04 18:30', '2026-03-04 23:30', '2026-03-05 08:30']);
  assert.equal(localMinute('2026-01-01T00:05:00Z', 'UTC'), '2026-01-01 00:05', 'midnight is 00, not 24');
  const d = new Date(late);
  const p = (n: number) => String(n).padStart(2, '0');
  assert.equal(localMinute(late), `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`, 'the zone of the machine by default');
  assert.equal(localMinute('soon'), 'soon', 'what does not parse is shown as it is');
});

test('a locale from outside is used when it is one, else none', () => {
  for (const [raw, want] of [['en-AU', 'en-AU'], ['fi-FI', 'fi-FI'], ['en-gb', 'en-GB'], [undefined, undefined], [null, undefined], ['', undefined], ['en_GB', undefined], ['not a locale', undefined], ['xx-YY', undefined], [42, undefined], [['en-GB'], undefined], [{}, undefined]] as const) {
    assert.equal(knownLocale(raw), want, JSON.stringify(raw));
  }
});

test('dates share their formatters: many rows make few', () => {
  const real = Intl.DateTimeFormat;
  let made = 0;
  Intl.DateTimeFormat = new Proxy(real, { construct: (t, args: ConstructorParameters<typeof real>) => (made++, new t(...args)) });
  try {
    for (let i = 0; i < 200; i++) {
      const iso = new Date(Date.UTC(2025, 0, 1 + i * 3)).toISOString();
      shortDate(iso, { locale: 'nl-NL', timeZone: 'Europe/Amsterdam' });
      localMinute(iso, 'Europe/Amsterdam');
    }
  } finally {
    Intl.DateTimeFormat = real;
  }
  assert.ok(made <= 5, `${made} formatters`);
  // Another locale or zone is another formatter.
  assert.notEqual(shortDate('2020-03-04T23:30:00Z', { locale: 'nl-NL', timeZone: 'Asia/Tokyo' })!.text, shortDate('2020-03-04T23:30:00Z', { locale: 'nl-NL', timeZone: 'UTC' })!.text);
});

test('AT-3 news of the pull request is a pill each on the card, and a sentence that says who is told', () => {
  const news = { failed: true, reviews: 0, remarks: 2, text: 'CI failed.' };
  assert.deepEqual(extraPills(card({ news })).map((p) => [p.label, p.className]), [['CI failed', 'st-ci-failed'], ['2 new comments', 'st-comments']]);
  assert.deepEqual(newsLabels({ news: { ...news, failed: false, remarks: 1 } }), ['1 new comment']);
  assert.deepEqual(newsLabels({ news: { ...news, failed: false, reviews: 1, remarks: 0 } }), ['1 new review']);
  assert.deepEqual(newsLabels({ news: { ...news, failed: false, reviews: 2, remarks: 1 } }), ['2 new reviews, 1 comment']);
  assert.deepEqual(newsLabels({}), []);
  assert.equal(newsNote({ news, live: false }), 'CI failed. Its next session starts with this.');
  assert.equal(newsNote({ news, live: true }), 'CI failed. Its session is told when it is idle.');
  assert.equal(newsNote({ news: { ...news, withPrompt: true }, live: true }), 'CI failed. Its session is told with your next prompt.');
  assert.equal(newsNote({ live: true }), undefined);
});
