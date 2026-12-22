import type { BeadCard, BeadDetail } from '../../../src/cockpit/model.ts';
import { byPriorityThenId, compareIds } from '../../../src/core/order.ts';
import { compareIdLists, compareNumbers, compareStage, compareStatus, compareText, orderBy, sortRows, timeOf, type Compare, type Order, type Sorting } from './sort.ts';

export type { Sorting } from './sort.ts';

/** A column. One with data must say how it sorts; `control` is for a column that holds only buttons. */
export type Heading<T> = { key: string; label: string; order: Order<T>; control?: never } | { key: string; label: string; control: true };

/** A table of the cockpit: its columns in order, its sort until the engineer picks one, and the order of equal rows. */
export type TableDef<T> = { /** Where its sort is kept in `localStorage`. */ key: string; columns: readonly Heading<T>[]; sort: Sorting; tie: Compare<T> };

export function sortTable<T>(table: TableDef<T>, rows: readonly T[], sort: Sorting): T[] {
  const c = table.columns.find((x) => x.key === sort.by);
  return c && !c.control ? sortRows(rows, c.order, sort.dir, table.tie) : [...rows].sort(table.tie);
}

/* ---------- beads ---------- */

export type CardSortKey = 'priority' | 'status' | 'stage' | 'type' | 'updated' | 'title' | 'id' | 'blockedBy' | 'queue' | 'epic';

const CARD_ORDERS: Record<Exclude<CardSortKey, 'queue'>, Order<BeadCard>> = {
  priority: orderBy((c) => c.priority, compareNumbers),
  status: orderBy((c) => c, compareStatus),
  stage: orderBy((c) => c.stage, compareStage),
  type: orderBy((c) => c.type, compareText),
  updated: orderBy((c) => timeOf(c.updatedAt), compareNumbers),
  title: orderBy((c) => c.title, compareText),
  id: orderBy((c) => c.id, compareIds),
  blockedBy: orderBy((c) => c.blockedBy, compareIdLists),
  epic: orderBy((c) => c.parent, compareIds),
};

/** How cards sort by `key`. `queue` is by the place in the queue, which only a Backlog bead has. */
export function cardOrder(key: CardSortKey, queue: readonly string[] = []): Order<BeadCard> {
  if (key !== 'queue') return CARD_ORDERS[key];
  const at = new Map(queue.map((id, i) => [id, i]));
  return orderBy((c) => (c.stage === 'backlog' ? at.get(c.id) : undefined), compareNumbers);
}

const col = (key: CardSortKey, label: string, queue?: readonly string[]): Heading<BeadCard> => ({ key, label, order: cardOrder(key, queue) });
const URGENT_FIRST: Sorting = { by: 'priority', dir: 'asc' };

/** What Epics can sort by: its headings, and Last updated, which only the Sort select offers. */
export const EPIC_SORT_KEYS = ['priority', 'status', 'stage', 'type', 'updated', 'title', 'id', 'blockedBy', 'queue'] as const satisfies readonly CardSortKey[];

/** An epic's children. The sort is part of the view (filter.ts), as the Sort select sets it too. */
export const epicTable = (queue: readonly string[]): TableDef<BeadCard> => ({
  key: 'cockpit.epics.view',
  columns: [col('queue', 'Queue', queue), col('id', 'Child'), col('priority', 'Prio'), col('title', 'Title'), col('type', 'Type'), col('status', 'Status'), col('stage', 'Stage'), col('blockedBy', 'Blocked by')],
  sort: URGENT_FIRST,
  tie: byPriorityThenId,
});

export const MILESTONE_TABLE: TableDef<BeadCard> = {
  key: 'cockpit.milestones.sort',
  columns: [col('epic', 'Epic'), col('id', 'Bead'), col('priority', 'Prio'), col('title', 'Title'), col('type', 'Type'), col('status', 'Status'), col('stage', 'Stage'), { key: 'remove', label: 'Remove', control: true }],
  sort: URGENT_FIRST,
  tie: byPriorityThenId,
};

export const REVIEW_TABLE: TableDef<BeadCard> = {
  key: 'cockpit.review.sort',
  columns: [
    col('id', 'Bead'),
    col('priority', 'Prio'),
    col('title', 'Change'),
    {
      key: 'pr',
      label: 'Pull request',
      order: orderBy((c) => c.pr, (a, b) => compareText(`${a.owner}/${a.repo}`, `${b.owner}/${b.repo}`) || a.number - b.number),
    },
  ],
  sort: URGENT_FIRST,
  tie: byPriorityThenId,
};

/* ---------- bead detail ---------- */

type Session = BeadDetail['sessions'][number];
type Comment = BeadDetail['comments'][number];

/** Session and comment ids are UUIDs: hex text, where a run of digits is no number. A v7 one starts with its time. */
const compareUuids: Compare<string> = (a, b) => a.localeCompare(b);

const SESSION_STATES = ['live', 'ended', 'archived'] as const;
export const sessionState = (s: Session): (typeof SESSION_STATES)[number] => (!s.endedAt ? 'live' : s.archived ? 'archived' : 'ended');

export const SESSION_TABLE: TableDef<Session> = {
  key: 'cockpit.sessions.sort',
  columns: [
    { key: 'session', label: 'Session', order: orderBy((s) => s.sessionId, compareUuids) },
    { key: 'started', label: 'Started', order: orderBy((s) => timeOf(s.startedAt), compareNumbers) },
    { key: 'state', label: 'State', order: orderBy((s) => SESSION_STATES.indexOf(sessionState(s)), compareNumbers) },
  ],
  sort: { by: 'started', dir: 'asc' },
  tie: (a, b) => compareUuids(a.sessionId, b.sessionId),
};

export const COMMENT_TABLE: TableDef<Comment> = {
  key: 'cockpit.comments.sort',
  columns: [
    { key: 'when', label: 'When', order: orderBy((c) => timeOf(c.created_at), compareNumbers) },
    { key: 'who', label: 'Who', order: orderBy((c) => c.author, compareText) },
    { key: 'comment', label: 'Comment', order: orderBy((c) => c.text, compareText) },
  ],
  sort: { by: 'when', dir: 'desc' },
  // Newest first, as newestFirst in detail.ts has it.
  tie: (a, b) => compareUuids(String(b.id), String(a.id)),
};
