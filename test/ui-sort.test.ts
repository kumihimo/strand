import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BeadCard, BeadDetail } from '../src/cockpit/model.ts';
import { byPriorityThenId, compareIds } from '../src/core/order.ts';
import { newestFirst } from '../ui/src/lib/detail.ts';
import { DEFAULT_VIEW, applyEpics, shownEpics, SORT_KEYS, type ViewState } from '../ui/src/lib/filter.ts';
import { compareIdLists, compareNumbers, compareStage, compareStatus, compareText, nextSort, orderBy, parseSort, sortRows, timeOf } from '../ui/src/lib/sort.ts';
import { COMMENT_TABLE, EPIC_SORT_KEYS, MILESTONE_TABLE, SESSION_TABLE, epicTable, sortTable, type Sorting, type TableDef } from '../ui/src/lib/tables.ts';
import { readStoredSort, readStoredView, writeStoredSort, writeStoredView, type ViewStorage } from '../ui/src/useStoredView.ts';

const card = (o: Partial<BeadCard>): BeadCard => ({
  id: 'b-1', title: 't', type: 'task', priority: 2, status: 'open', stage: 'backlog',
  ready: false, blockedBy: [], live: false, needsYou: false, held: false, awaitingApproval: false, ciUnknown: false, labels: [], context: [], ...o,
});
const ids = (cs: readonly { id: string }[]) => cs.map((c) => c.id);

/* ---------- values sort by meaning ---------- */

test('bead ids compare by the number in each part', () => {
  const xs = ['s-499.22', 's-499.3', 's-500', 's-499', 's-1000', 's-499.3.10', 's-499.3.9'];
  assert.deepEqual([...xs].sort(compareIds), ['s-499', 's-499.3', 's-499.3.9', 's-499.3.10', 's-499.22', 's-500', 's-1000']);
  assert.notEqual(compareIds('s-01', 's-1'), 0, 'two ids are never equal');
});

test('byPriorityThenId breaks a tie by the number in the id', () => {
  assert.deepEqual(ids([card({ id: 'b-10' }), card({ id: 'b-9' }), card({ id: 'b-11', priority: 0 })].sort(byPriorityThenId)), ['b-11', 'b-9', 'b-10']);
});

test('text compares by locale: case and accents do not split the alphabet, numbers go by size', () => {
  assert.deepEqual(['Zebra', 'éclair', 'apple', 'Eel', 'Card 10', 'Card 9'].sort(compareText), ['apple', 'Card 9', 'Card 10', 'éclair', 'Eel', 'Zebra']);
});

test('dates compare by time, whatever the offset; a broken date is empty', () => {
  assert.ok(timeOf('2026-01-01T12:00:00+05:00')! < timeOf('2026-01-01T08:00:00Z')!);
  assert.equal(timeOf('soon'), undefined);
  assert.equal(timeOf(undefined), undefined);
});

test('stage goes in board order', () => {
  assert.deepEqual((['done', 'build', 'backlog', 'review', 'specify', 'verify'] as const).toSorted(compareStage), ['backlog', 'specify', 'build', 'verify', 'review', 'done']);
});

test('status goes in the order of the pill the table shows', () => {
  const cs = [
    card({ id: 'closed', status: 'closed', stage: 'done' }),
    card({ id: 'held', status: 'deferred', held: true }),
    card({ id: 'blocked', blockedBy: ['x'] }),
    card({ id: 'ready', ready: true }),
    card({ id: 'approve', status: 'in_progress', awaitingApproval: true }),
    card({ id: 'working', status: 'in_progress' }),
  ];
  assert.deepEqual(ids(cs.toSorted(compareStatus)), ['working', 'approve', 'ready', 'blocked', 'held', 'closed']);
});

test('lists of ids compare item by item, and a shorter list goes first', () => {
  assert.deepEqual([['a-10'], ['a-2', 'a-9'], ['a-2']].sort(compareIdLists), [['a-2'], ['a-2', 'a-9'], ['a-10']]);
});

test('empty values go last both ways and ties keep one order both ways', () => {
  type R = { id: string; n?: number; s?: string };
  const rows: R[] = [{ id: 'r-10', n: 1 }, { id: 'r-3' }, { id: 'r-2', n: 1 }, { id: 'r-1', n: 5 }, { id: 'r-4', n: Number.NaN }];
  const tie = (a: R, b: R) => compareIds(a.id, b.id);
  const n = orderBy((r: R) => r.n, compareNumbers);
  assert.deepEqual(ids(sortRows(rows, n, 'asc', tie)), ['r-2', 'r-10', 'r-1', 'r-3', 'r-4']);
  assert.deepEqual(ids(sortRows(rows, n, 'desc', tie)), ['r-1', 'r-2', 'r-10', 'r-3', 'r-4']);
  assert.deepEqual(ids(rows), ['r-10', 'r-3', 'r-2', 'r-1', 'r-4'], 'the input is left alone');
  const s = orderBy((r: R) => r.s, compareText);
  const words: R[] = [{ id: 'w-1', s: '' }, { id: 'w-2', s: 'b' }, { id: 'w-3', s: ' ' }, { id: 'w-4', s: 'a' }];
  assert.deepEqual(ids(sortRows(words, s, 'desc', tie)), ['w-2', 'w-4', 'w-1', 'w-3']);
});

/* ---------- headings ---------- */

test('a click sorts ascending, the next one reverses, another column starts ascending', () => {
  assert.deepEqual(nextSort({ by: 'title', dir: 'asc' }, 'title'), { by: 'title', dir: 'desc' });
  assert.deepEqual(nextSort({ by: 'title', dir: 'desc' }, 'title'), { by: 'title', dir: 'asc' });
  assert.deepEqual(nextSort({ by: 'title', dir: 'desc' }, 'stage'), { by: 'stage', dir: 'asc' });
});

type Session = BeadDetail['sessions'][number];
type Comment = BeadDetail['comments'][number];
const session = (sessionId: string, o: Partial<Session> = {}) => ({ sessionId, beadId: 'b-1', startedAt: '2026-01-01T00:00:00Z', ...o }) as Session;
const comment = (id: string, o: Partial<Comment> = {}): Comment => ({ id, author: 'a', text: 'x', created_at: '2026-01-01T00:00:00Z', ...o });

/** Two rows that differ in every column, the first one smaller in each. */
const CARDS: [BeadCard, BeadCard] = [
  card({ id: 'b-2', title: 'Apple', type: 'bug', priority: 0, status: 'in_progress', stage: 'backlog', parent: 'e-2', blockedBy: ['b-8'], createdAt: '2025-12-31T23:59:59Z' }),
  card({ id: 'b-10', title: 'Pear', type: 'task', priority: 3, status: 'closed', stage: 'done', parent: 'e-10', blockedBy: ['b-9'], createdAt: '2026-01-01T00:00:00Z' }),
];
const sorts = <T>(name: string, table: TableDef<T>, rows: [T, T], skip: string[] = []) => {
  for (const c of table.columns) {
    if (c.control || skip.includes(c.key)) continue;
    test(`${name}: ${c.label} sorts both ways`, () => {
      assert.deepEqual(sortTable(table, [rows[1], rows[0]], { by: c.key, dir: 'asc' }), rows);
      assert.deepEqual(sortTable(table, rows, { by: c.key, dir: 'desc' }), [rows[1], rows[0]]);
    });
  }
};
sorts('Epics', epicTable([]), CARDS, ['queue']);
sorts('Milestones', MILESTONE_TABLE, CARDS);
sorts('Sessions', SESSION_TABLE, [session('s-a'), session('s-b', { startedAt: '2026-01-02T00:00:00Z', endedAt: '2026-01-02T01:00:00Z' })]);
sorts('Comments', COMMENT_TABLE, [comment('1'), comment('2', { created_at: '2026-01-02T00:00:00Z', author: 'b', text: 'y' })]);

test('Epics: Queue sorts by the place in the queue, and beads not queued stay last', () => {
  const cs = [card({ id: 'b-1' }), card({ id: 'b-2' }), card({ id: 'b-3' }), card({ id: 'b-4', stage: 'build' })];
  const queue = ['b-4', 'b-3', 'b-1'];
  assert.deepEqual(ids(sortTable(epicTable(queue), cs, { by: 'queue', dir: 'asc' })), ['b-3', 'b-1', 'b-2', 'b-4']);
  assert.deepEqual(ids(sortTable(epicTable(queue), cs, { by: 'queue', dir: 'desc' })), ['b-1', 'b-3', 'b-2', 'b-4']);
});

test('Epics: the heading and the Sort select are one order', () => {
  const queue = ['b-1'];
  const cs = [...CARDS, card({ id: 'b-1', title: 'Mango', ready: true })];
  const epics = [{ id: 'e', title: 'e', priority: 1, status: 'open', subEpics: 0, total: cs.length, counts: { closed: 0, inProgress: 0, ready: 0, blocked: 0 }, children: cs }];
  for (const c of epicTable(queue).columns) {
    if (c.control) continue;
    assert.ok((EPIC_SORT_KEYS as readonly string[]).includes(c.key), `${c.label} is missing from the Sort select`);
    for (const dir of ['asc', 'desc'] as const) {
      const viaSelect: BeadCard[] = applyEpics(epics, { ...DEFAULT_VIEW, hideClosed: false, sort: c.key as (typeof EPIC_SORT_KEYS)[number], dir }, queue)[0]!.children;
      assert.deepEqual(ids(viaSelect), ids(sortTable(epicTable(queue), cs, { by: c.key, dir })), `${c.key} ${dir}`);
    }
  }
});

test('the default order is the one each view had: most urgent first, oldest session first, newest comment first', () => {
  const cs = [card({ id: 'b-10' }), card({ id: 'b-2' }), card({ id: 'b-3', priority: 0 })];
  for (const t of [epicTable([]), MILESTONE_TABLE]) assert.deepEqual(ids(sortTable(t, cs, t.sort)), ['b-3', 'b-2', 'b-10']);
  assert.deepEqual({ by: DEFAULT_VIEW.sort, dir: DEFAULT_VIEW.dir }, epicTable([]).sort);
  const ss = [session('b', { startedAt: '2026-01-02T00:00:00Z' }), session('a')];
  assert.deepEqual(sortTable(SESSION_TABLE, ss, SESSION_TABLE.sort).map((s) => s.sessionId), ['a', 'b']);
  const cm = [comment('1'), comment('3'), comment('2', { created_at: '2026-02-01T00:00:00Z' })];
  assert.deepEqual(ids(sortTable(COMMENT_TABLE, cm, COMMENT_TABLE.sort)), ids(newestFirst(cm)));
});

test('comments and sessions of one second keep the order they were made in: their ids are text, not numbers', () => {
  // UUIDv7: the time comes first, in hex, so 0199f9 is before 0199fa and 01a before 01b, whatever the digits say.
  const uuids = ['0199f9e2-7c10-7a01-8000-000000000001', '0199f9e2-7c9f-7a01-8000-000000000001', '0199f9e2-7ca1-7a01-8000-000000000001', '0199f9e2-7d02-7a01-8000-000000000001', '0199f9e2-8a00-7a01-8000-000000000001', '0199f9e2-10ab-7a01-8000-000000000001', '0199f9e2-9bcd-7a01-8000-000000000001'].sort();
  const mixed = [3, 0, 6, 1, 5, 2, 4].map((i) => uuids[i]!);
  const cm = mixed.map((id) => comment(id));
  assert.deepEqual(ids(sortTable(COMMENT_TABLE, cm, COMMENT_TABLE.sort)), uuids.toReversed());
  assert.deepEqual(ids(sortTable(COMMENT_TABLE, cm, COMMENT_TABLE.sort)), ids(newestFirst(cm)));
  assert.deepEqual(ids(sortTable(COMMENT_TABLE, cm, { by: 'who', dir: 'asc' })), uuids.toReversed());
  const ss = mixed.map((id) => session(id));
  for (const by of ['started', 'session']) assert.deepEqual(sortTable(SESSION_TABLE, ss, { by, dir: 'asc' }).map((x) => x.sessionId), uuids, by);
});

/* ---------- live updates ---------- */

/** What two polls bring, each in the server's order (priority, then id): b-1 is renamed, b-3 is new, b-4 is gone. */
const POLL_1 = [card({ id: 'b-1', title: 'Alpha', priority: 0, stage: 'review' }), card({ id: 'b-2', title: 'Mango', priority: 1, stage: 'review', labels: ['gone'] }), card({ id: 'b-4', title: 'Pear', priority: 2, stage: 'review' })];
const POLL_2 = [card({ id: 'b-1', title: 'Zulu', priority: 0, stage: 'review' }), card({ id: 'b-2', title: 'Mango', priority: 1, stage: 'review' }), card({ id: 'b-3', title: 'Orange', priority: 3, stage: 'review' })];

test('live update: Milestones keeps the chosen sort over changed, new and gone rows', () => {
  const s = memory();
  // Two presses on Title, as the heading does it.
  for (let i = 0; i < 2; i++) writeStoredSort(MILESTONE_TABLE, nextSort(readStoredSort(MILESTONE_TABLE, s), 'title'), s);
  const shown = (cs: BeadCard[]) => ids(sortTable(MILESTONE_TABLE, cs, readStoredSort(MILESTONE_TABLE, s)));
  assert.deepEqual(shown(POLL_1), ['b-4', 'b-2', 'b-1']);
  assert.deepEqual(shown(POLL_2), ['b-1', 'b-3', 'b-2']);
});

test('live update: Epics keeps the chosen sort, also when a filter value goes with the old rows, and follows the queue', () => {
  const epics = (children: BeadCard[]) => [{ id: 'e', title: 'e', priority: 1, status: 'open', subEpics: 0, total: children.length, counts: { closed: 0, inProgress: 0, ready: 0, blocked: 0 }, children }];
  const shown = (children: BeadCard[], view: ViewState, queue: string[] = []) => ids(shownEpics(epics(children), view, queue).epics[0]!.children);
  const byTitle: ViewState = { ...DEFAULT_VIEW, sort: 'title', dir: 'desc' };
  assert.deepEqual(shown(POLL_1, byTitle), ['b-4', 'b-2', 'b-1']);
  assert.deepEqual(shown(POLL_2, byTitle), ['b-1', 'b-3', 'b-2']);
  const filtered = { ...byTitle, label: ['gone'] };
  assert.deepEqual(shown(POLL_1, filtered), ['b-2']);
  assert.deepEqual(shown(POLL_2, filtered), ['b-1', 'b-3', 'b-2'], 'the dead filter goes, the sort stays');
  const backlog = POLL_2.map((c) => ({ ...c, stage: 'backlog' as const }));
  assert.deepEqual(shown(backlog, { ...DEFAULT_VIEW, sort: 'queue' }, ['b-3', 'b-2']), ['b-3', 'b-2', 'b-1']);
  assert.deepEqual(shown(backlog, { ...DEFAULT_VIEW, sort: 'queue' }, ['b-2']), ['b-2', 'b-1', 'b-3']);
});

test('live update: sessions and comments keep the chosen sort', () => {
  const by: Sorting = { by: 'state', dir: 'asc' };
  const ended = { endedAt: '2026-01-03T00:00:00Z' };
  const names = (ss: Session[]) => sortTable(SESSION_TABLE, ss, by).map((x) => x.sessionId);
  assert.deepEqual(names([session('a', ended), session('b'), session('c')]), ['b', 'c', 'a']);
  assert.deepEqual(names([session('a', ended), session('b', ended), session('d')]), ['d', 'a', 'b']);
  const who: Sorting = { by: 'who', dir: 'asc' };
  assert.deepEqual(ids(sortTable(COMMENT_TABLE, [comment('1', { author: 'Zoe' }), comment('2', { author: 'Al' })], who)), ['2', '1']);
  assert.deepEqual(ids(sortTable(COMMENT_TABLE, [comment('1', { author: 'Zoe' }), comment('3', { author: 'Bo' })], who)), ['3', '1']);
});

/* ---------- storage ---------- */

function memory(): ViewStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

test('each table keeps its own sort', () => {
  const s = memory();
  writeStoredSort(MILESTONE_TABLE, { by: 'stage', dir: 'desc' }, s);
  writeStoredSort(SESSION_TABLE, { by: 'state', dir: 'asc' }, s);
  assert.deepEqual(readStoredSort(MILESTONE_TABLE, s), { by: 'stage', dir: 'desc' });
  assert.deepEqual(readStoredSort(SESSION_TABLE, s), { by: 'state', dir: 'asc' });
  assert.deepEqual(readStoredSort(COMMENT_TABLE, s), COMMENT_TABLE.sort);
});

test('a stored sort that is not valid is the default', () => {
  const s = memory();
  const bad = ['{no', 'null', '[]', '7', '{}', '{"by":"colour","dir":"asc"}', '{"by":"title","dir":"up"}', '{"by":"title"}', '{"by":"remove","dir":"asc"}', '{"by":"constructor","dir":"asc"}'];
  for (const raw of bad) {
    s.data.set(MILESTONE_TABLE.key, raw);
    assert.deepEqual(readStoredSort(MILESTONE_TABLE, s), MILESTONE_TABLE.sort, raw);
  }
  const throwing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => undefined };
  assert.deepEqual(readStoredSort(MILESTONE_TABLE, throwing), MILESTONE_TABLE.sort);
  assert.doesNotThrow(() => writeStoredSort(MILESTONE_TABLE, { by: 'title', dir: 'asc' }, throwing));
  assert.deepEqual(parseSort('{"by":"a","dir":"desc"}', ['a'], { by: 'b', dir: 'asc' }), { by: 'a', dir: 'desc' });
});

test('Epics keeps a sort by a heading that the Board does not have; on the Board it is the default', () => {
  const s = memory();
  writeStoredView('k', { ...DEFAULT_VIEW, sort: 'blockedBy', dir: 'desc', text: 'x' }, s);
  const epics = readStoredView('k', s, EPIC_SORT_KEYS);
  assert.deepEqual([epics.sort, epics.dir, epics.text], ['blockedBy', 'desc', 'x']);
  const board = readStoredView('k', s);
  assert.deepEqual([board.sort, board.text], ['priority', 'x']);
  assert.ok(!SORT_KEYS.includes('blockedBy'));
});

test('a sort by date created is kept on the Board, Epics and Milestones; a version that does not know it uses its default', () => {
  const s = memory();
  writeStoredView('board', { ...DEFAULT_VIEW, sort: 'created', dir: 'desc', text: 'x' }, s);
  for (const keys of [undefined, EPIC_SORT_KEYS]) {
    const v = readStoredView('board', s, keys);
    assert.deepEqual([v.sort, v.dir, v.text], ['created', 'desc', 'x']);
  }
  writeStoredSort(MILESTONE_TABLE, { by: 'created', dir: 'desc' }, s);
  assert.deepEqual(readStoredSort(MILESTONE_TABLE, s), { by: 'created', dir: 'desc' });
  const older = readStoredView('board', s, SORT_KEYS.filter((k) => k !== 'created'));
  assert.deepEqual([older.sort, older.text], ['priority', 'x']);
  const olderTable = { ...MILESTONE_TABLE, columns: MILESTONE_TABLE.columns.filter((c) => c.key !== 'created') };
  assert.deepEqual(readStoredSort(olderTable, s), MILESTONE_TABLE.sort);
});

/* ---------- no table without sorting ---------- */

const UI = fileURLToPath(new URL('../ui/src/', import.meta.url));
const files = readdirSync(UI, { recursive: true, encoding: 'utf8' })
  .map((f) => f.replaceAll(path.sep, '/'))
  .filter((f) => f.endsWith('.tsx') && !f.startsWith('components/ui/'));

test('every table goes through DataTable, whose columns must sort', () => {
  // Markdown renders a table an author wrote in a bead's text: a document, not data of the app.
  const may = ['components/DataTable.tsx', 'components/Markdown.tsx'];
  const raw = /<(?:table|thead|th|Table|TableHeader|TableHead)[\s>/]|ui\/table\.tsx['"]|role=["'{]+(?:table|grid|treegrid|columnheader)|createElement\(['"](?:table|th)/;
  const cells = /^import \{ (?:TableCell|TableRow)(?:, (?:TableCell|TableRow))* \} from '[./]+components\/ui\/table\.tsx';$/;
  const found = files
    .filter((f) => !may.includes(f))
    .flatMap((f) => readFileSync(path.join(UI, f), 'utf8').split(/\r?\n/).filter((l) => raw.test(l) && !cells.test(l)).map((l) => `${f}: ${l.trim()}`));
  assert.deepEqual(found, []);
});

/** Columns that may skip sorting: they hold only buttons. A new one is a decision, so it is made here too. */
const CONTROLS = ["{ key: 'remove', label: 'Remove', control: true }"];

test('no column opts out of sorting but the ones listed here', () => {
  // The source, not the exports, so a table nobody registered is seen as well.
  const sources = readdirSync(UI, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
  const found = sources.flatMap((f) =>
    [...readFileSync(path.join(UI, f), 'utf8').matchAll(/\{[^{}]*\bcontrol\b['"]?\s*:(?!\s*never)[^{}]*\}/g)].map((m) => m[0]).filter((m) => m !== "{ key: string; label: string; control: true }"),
  );
  assert.deepEqual(found, CONTROLS);
});

test('each table has a sort key of its own', () => {
  assert.equal(new Set([MILESTONE_TABLE, SESSION_TABLE, COMMENT_TABLE].map((t) => t.key)).size, 3);
});
