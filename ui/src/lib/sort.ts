import type { BeadCard } from '../../../src/cockpit/model.ts';
import { compareIds } from '../../../src/core/order.ts';
import type { Stage } from '../../../src/core/stage.ts';
import { statusPill, type StatusPillText } from './format.ts';

/* One comparator per kind of value, and how rows are put in order with one. No React and no Node imports. */

export type SortDir = 'asc' | 'desc';
export type Sorting = { by: string; dir: SortDir };
export type Compare<V> = (a: V, b: V) => number;
/** Orders two rows by one column. The direction is part of it, since an empty value goes last in both. */
export type Order<T> = (a: T, b: T, dir: SortDir) => number;

/* ---------- kinds of value ---------- */

export const compareNumbers: Compare<number> = (a, b) => a - b;

const text = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
/** By the reader's locale, ignoring case. A number inside goes by its size. */
export const compareText: Compare<string> = (a, b) => text.compare(a, b);

/** A date as a time, to compare as a number. No date, or one that does not parse, is empty. */
export function timeOf(iso: string | undefined): number | undefined {
  const t = iso ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(t) ? undefined : t;
}

/** Item by item; when one list is the start of the other, the shorter goes first. */
export const compareIdLists: Compare<readonly string[]> = (a, b) => {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const c = compareIds(a[i]!, b[i]!);
    if (c) return c;
  }
  return a.length - b.length;
};

/** Position of each stage on the board. A `Record` over `Stage`, so adding a stage fails to compile until it is placed here. */
const STAGE_RANK: Record<Stage, number> = { backlog: 0, specify: 1, build: 2, verify: 3, review: 4, done: 5 };
export const STAGE_ORDER: readonly Stage[] = (Object.keys(STAGE_RANK) as Stage[]).sort((a, b) => STAGE_RANK[a] - STAGE_RANK[b]);
export const compareStage: Compare<Stage> = (a, b) => STAGE_RANK[a] - STAGE_RANK[b];

type KnownStatus = 'in_progress' | 'open' | 'blocked' | 'deferred' | 'closed';
const STATUS_RANK: Record<KnownStatus, number> = { in_progress: 0, open: 1, blocked: 2, deferred: 3, closed: 4 };
export const STATUS_ORDER: readonly string[] = (Object.keys(STATUS_RANK) as KnownStatus[]).sort((a, b) => STATUS_RANK[a] - STATUS_RANK[b]);
const statusRank = (s: string): number => (Object.hasOwn(STATUS_RANK, s) ? STATUS_RANK[s as KnownStatus] : STATUS_ORDER.length);

const PILL_RANK: Record<StatusPillText, number> = { 'in progress': 0, 'awaiting approval': 1, ready: 2, blocked: 3, 'on hold': 4, closed: 5 };
const pillRank = (c: BeadCard): number => (Object.hasOwn(STATUS_RANK, c.status) ? PILL_RANK[statusPill(c)] : STATUS_ORDER.length + 1);
/** By the status pill, which is what the engineer sees, then by the bead's own status. An unknown status goes after the known ones. */
export const compareStatus: Compare<BeadCard> = (a, b) => pillRank(a) - pillRank(b) || statusRank(a.status) - statusRank(b.status);

/* ---------- rows ---------- */

const isEmpty = (v: unknown): boolean =>
  v === undefined || v === null || Number.isNaN(v) || (typeof v === 'string' && v.trim() === '') || (Array.isArray(v) && v.length === 0);

/** The order of a column: `of` reads its value from a row, `compare` knows the kind. Empty values go last both ways. */
export function orderBy<T, V>(of: (row: T) => V | undefined, compare: Compare<V>): Order<T> {
  return (a, b, dir) => {
    const [x, y] = [of(a), of(b)];
    if (isEmpty(x) || isEmpty(y)) return Number(isEmpty(x)) - Number(isEmpty(y));
    return (dir === 'desc' ? -1 : 1) * compare(x as V, y as V);
  };
}

/** A sorted copy. Equal rows are in `tie` order whatever the direction, so they never swap by themselves. */
export function sortRows<T>(rows: readonly T[], order: Order<T>, dir: SortDir, tie: Compare<T>): T[] {
  return [...rows].sort((a, b) => order(a, b, dir) || tie(a, b));
}

/** What a click on a column's heading does: sort by it, or reverse it. */
export function nextSort(cur: Sorting, by: string): Sorting {
  return { by, dir: cur.by === by && cur.dir === 'asc' ? 'desc' : 'asc' };
}

/** Reads a stored sort. An unknown column or direction, or anything broken, is the default. */
export function parseSort(raw: string | null, columns: readonly string[], fallback: Sorting): Sorting {
  try {
    const o = JSON.parse(raw ?? 'null') as Partial<Sorting> | null;
    if (o && columns.includes(o.by as string) && (o.dir === 'asc' || o.dir === 'desc')) return { by: o.by as string, dir: o.dir };
  } catch {
    // Not JSON: the default.
  }
  return fallback;
}
