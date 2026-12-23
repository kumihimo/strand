import type { BeadCard, Epic, EpicRef, MilestoneRef } from '../../../src/cockpit/model.ts';
import { byPriorityThenId } from '../../../src/core/order.ts';
import { columnsFor, type ColumnKey } from './format.ts';
import { STAGE_ORDER, STATUS_ORDER, type SortDir } from './sort.ts';
import { cardOrder, type EPIC_SORT_KEYS } from './tables.ts';

/** Epics has every key; the Board has those in SORT_KEYS. */
export type SortKey = (typeof EPIC_SORT_KEYS)[number];

export type ViewState = {
  sort: SortKey;
  dir: SortDir;
  status: string[];
  stage: string[];
  type: string[];
  repo: string[];
  label: string[];
  epic?: string;
  /** A milestone id, or NO_MILESTONE for beads in none. */
  milestone?: string;
  ready: boolean;
  blocked: boolean;
  text: string;
  hideEmptyEpics: boolean;
  /** A view setting, not a filter: closed beads stay hidden unless a session still runs on them, or Status closed or Stage Done is ticked. */
  hideClosed: boolean;
  /** A view setting, not a filter: the Board shows one lane per milestone. */
  groupByMilestone: boolean;
};

export const DEFAULT_VIEW: ViewState = {
  sort: 'priority',
  dir: 'asc',
  status: [],
  stage: [],
  type: [],
  repo: [],
  label: [],
  ready: false,
  blocked: false,
  text: '',
  hideEmptyEpics: true,
  hideClosed: true,
  groupByMilestone: false,
};

/** The epic filter value for cards that have no parent. */
export const NO_EPIC = '(none)';
/** The milestone filter value for cards in no milestone. */
export const NO_MILESTONE = '(none)';

/** What the Board's Sort select offers. */
export const SORT_KEYS: readonly SortKey[] = ['priority', 'status', 'stage', 'type', 'updated', 'created', 'title'];
export { STAGE_ORDER, STATUS_ORDER };

/* ---------- filtering ---------- */

/** Whether any filter is set. Sort, the epics toggle, Hide closed and Group by milestone are not filters. */
export function isFiltering(v: ViewState): boolean {
  return (
    v.status.length > 0 || v.stage.length > 0 || v.type.length > 0 || v.repo.length > 0 || v.label.length > 0 ||
    v.epic !== undefined || v.milestone !== undefined || v.ready || v.blocked || v.text.trim() !== ''
  );
}

/** Blocked means it waits on an open bead, or its status says so. */
const isBlocked = (c: BeadCard): boolean => c.blockedBy.length > 0 || c.status === 'blocked';

/** Closed: the status says so, or the bead sits in Done (the rule `statusPill` in format.ts uses). */
export const isClosed = (c: Pick<BeadCard, 'status' | 'stage'>): boolean => c.status === 'closed' || c.stage === 'done';

/** Asking for closed beads by Status or Stage shows them whatever Hide closed says. */
const asksForClosed = (v: ViewState): boolean => v.status.includes('closed') || v.stage.includes('done');

/** Hide closed takes the card out. A session can outlive its bead, as when the PR merges. No other list has one the app did not start. */
export const hiddenAsClosed = (card: BeadCard, v: ViewState): boolean => v.hideClosed && isClosed(card) && !card.live && !asksForClosed(v);

export function matches(card: BeadCard, v: ViewState): boolean {
  if (hiddenAsClosed(card, v)) return false;
  if (v.status.length && !v.status.includes(card.status)) return false;
  if (v.stage.length && !v.stage.includes(card.stage)) return false;
  if (v.type.length && !v.type.includes(card.type)) return false;
  if (v.repo.length && !(card.repo !== undefined && v.repo.includes(card.repo))) return false;
  if (v.label.length && !v.label.every((l) => card.labels.includes(l))) return false;
  if (v.epic !== undefined && (v.epic === NO_EPIC ? card.parent !== undefined : card.parent !== v.epic)) return false;
  if (v.milestone !== undefined && (v.milestone === NO_MILESTONE ? card.milestone !== undefined : card.milestone !== v.milestone)) return false;
  if (v.ready && !card.ready) return false;
  if (v.blocked && !isBlocked(card)) return false;
  const text = v.text.trim().toLowerCase();
  if (text && !card.id.toLowerCase().includes(text) && !card.title.toLowerCase().includes(text)) return false;
  return true;
}

/* ---------- sorting ---------- */

/**
 * Orders cards by the view's key and direction, the same way a table's heading does (tables.ts). Ties fall back to
 * priority, then id, whatever the direction. `queue` is for a sort by the place in it.
 */
export function compareCards(v: ViewState, queue: readonly string[] = []): (a: BeadCard, b: BeadCard) => number {
  const order = cardOrder(v.sort, queue);
  return (a, b) => order(a, b, v.dir) || byPriorityThenId(a, b);
}

/** Filtered, then sorted. Returns a new array. */
export function applyCards(cards: BeadCard[], v: ViewState, queue?: readonly string[]): BeadCard[] {
  return cards.filter((c) => matches(c, v)).sort(compareCards(v, queue));
}

/* ---------- board and epics ---------- */

/**
 * The six board columns. Which stage a card sits in comes from `columnsFor` (format.ts), the one place that
 * rule lives; this adds the filter and the sort on top. `total` ignores the filter.
 */
export function boardColumns(cards: BeadCard[], v: ViewState, queue: readonly string[] = []): { stage: ColumnKey; shown: BeadCard[]; total: number }[] {
  const grouped = columnsFor(cards, queue);
  // columnsFor already orders a column by priority then id, which is the default view's order.
  const cmp = v.sort === 'priority' && v.dir === 'asc' ? undefined : compareCards(v);
  const keys = Object.keys(grouped) as ColumnKey[];
  return keys.map((stage) => {
    const shown = grouped[stage].filter((c) => matches(c, v));
    // Queued is in queue order, which is the order beads start in: the sort never changes it.
    return { stage, shown: cmp && stage !== 'queued' ? shown.sort(cmp) : shown, total: grouped[stage].length };
  });
}

/** An epic on screen: open, or closed ones are asked for, or it is the one picked (`keep`), so that Close leaves it there with its Reopen. */
const epicShown = (e: Epic, v: ViewState, keep?: string): boolean => !v.hideClosed || e.status !== 'closed' || asksForClosed(v) || e.id === keep;

/** Children filtered and sorted. While filtering, epics with no shown child go, if the view says so. */
export function applyEpics(epics: Epic[], v: ViewState, queue?: readonly string[], keep?: string): Epic[] {
  const hide = v.hideEmptyEpics && isFiltering(v);
  const out: Epic[] = [];
  for (const e of epics) {
    if (!epicShown(e, v, keep)) continue;
    const children = applyCards(e.children, v, queue);
    if (hide && children.length === 0) continue;
    out.push({ ...e, children });
  }
  return out;
}

/* ---------- options and storage ---------- */

/**
 * `epicRefs` has each epic in `epics` that is one, and not another kind of parent. `epicTitles` has the titles of those,
 * and of a parent whose own card is among the cards. `milestones` are in lane
 * order, each with its title in `milestoneTitles`.
 */
export type ViewOptions = {
  types: string[];
  repos: string[];
  labels: string[];
  epics: string[];
  epicRefs: Record<string, EpicRef>;
  epicTitles: Record<string, string>;
  milestones: string[];
  milestoneTitles: Record<string, string>;
};

/** Shortens text to `max` characters, ending in an ellipsis when it was cut. */
export function truncate(text: string, max = 40): string {
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

/** The epic select's text: the id, then the title when known. */
export function epicLabel(id: string, titles: Record<string, string>): string {
  return Object.hasOwn(titles, id) ? `${id} ${truncate(titles[id]!)}` : id;
}

/** Number of filters set. Sort is not one. A group with several values counts once. */
export function activeCount(v: ViewState): number {
  const lists = [v.status, v.stage, v.type, v.repo, v.label];
  return (
    lists.filter((l) => l.length > 0).length +
    (v.epic !== undefined ? 1 : 0) +
    (v.milestone !== undefined ? 1 : 0) +
    (v.ready ? 1 : 0) +
    (v.blocked ? 1 : 0) +
    (v.text.trim() ? 1 : 0)
  );
}

const sorted = (s: Set<string>): string[] => [...s].sort((a, b) => a.localeCompare(b));

/** The values the filter lists offer, taken from the cards on screen and the milestone list. */
export function optionsFrom(cards: BeadCard[], milestones: readonly MilestoneRef[] = []): ViewOptions {
  const types = new Set<string>();
  const repos = new Set<string>();
  const labels = new Set<string>();
  const epics = new Set<string>();
  for (const c of cards) {
    types.add(c.type);
    if (c.repo) repos.add(c.repo);
    for (const l of c.labels) labels.add(l);
    if (c.parent) epics.add(c.parent);
  }
  const epicRefs: Record<string, EpicRef> = {};
  const epicTitles: Record<string, string> = {};
  for (const { epic } of cards) if (epic) [epicRefs[epic.id], epicTitles[epic.id]] = [epic, epic.title];
  for (const c of cards) if (epics.has(c.id)) epicTitles[c.id] = c.title;
  const milestoneTitles: Record<string, string> = {};
  for (const m of milestones) milestoneTitles[m.id] = m.title;
  return { types: sorted(types), repos: sorted(repos), labels: sorted(labels), epics: sorted(epics), epicRefs, epicTitles, milestones: milestones.map((m) => m.id), milestoneTitles };
}

const keep = (list: string[], allowed: readonly string[]): string[] => {
  const kept = list.filter((x) => allowed.includes(x));
  return kept.length === list.length ? list : kept;
};

/**
 * Drops filter values that no longer exist (a repo or label that is gone). Returns the same object when nothing
 * was dropped, so callers can use identity to see "no change".
 */
export function pruneView(v: ViewState, o: ViewOptions): ViewState {
  const next: ViewState = {
    ...v,
    status: keep(v.status, STATUS_ORDER),
    stage: keep(v.stage, STAGE_ORDER),
    type: keep(v.type, o.types),
    repo: keep(v.repo, o.repos),
    label: keep(v.label, o.labels),
  };
  if (v.epic !== undefined && v.epic !== NO_EPIC && !o.epics.includes(v.epic)) delete next.epic;
  if (v.milestone !== undefined && v.milestone !== NO_MILESTONE && !o.milestones.includes(v.milestone)) delete next.milestone;
  const same =
    next.status === v.status && next.stage === v.stage && next.type === v.type && next.repo === v.repo &&
    next.label === v.label && next.epic === v.epic && next.milestone === v.milestone;
  return same ? v : next;
}

const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []);

/** What Epics shows of the epics it has now: the stored view without the filter values that are gone, and the epics in it. */
export function shownEpics(data: Epic[], stored: ViewState, queue: readonly string[], keep?: string): { options: ViewOptions; view: ViewState; epics: Epic[] } {
  const options = optionsFrom(data.flatMap((e) => e.children));
  const view = pruneView(stored, options);
  return { options, view, epics: applyEpics(data, view, queue, keep) };
}

/** Reads a stored view. Anything broken becomes the default, field by field; so does a sort not in `sortKeys`. */
export function parseStoredView(raw: string | null, options?: ViewOptions, sortKeys: readonly SortKey[] = SORT_KEYS): ViewState {
  if (raw === null) return DEFAULT_VIEW;
  let o: unknown;
  try {
    o = JSON.parse(raw);
  } catch {
    return DEFAULT_VIEW;
  }
  if (typeof o !== 'object' || o === null || Array.isArray(o)) return DEFAULT_VIEW;
  const r = o as Record<string, unknown>;
  const v: ViewState = {
    sort: sortKeys.includes(r.sort as SortKey) ? (r.sort as SortKey) : DEFAULT_VIEW.sort,
    dir: r.dir === 'asc' || r.dir === 'desc' ? r.dir : DEFAULT_VIEW.dir,
    status: strings(r.status),
    stage: strings(r.stage),
    type: strings(r.type),
    repo: strings(r.repo),
    label: strings(r.label),
    ready: r.ready === true,
    blocked: r.blocked === true,
    text: typeof r.text === 'string' ? r.text : '',
    hideEmptyEpics: typeof r.hideEmptyEpics === 'boolean' ? r.hideEmptyEpics : DEFAULT_VIEW.hideEmptyEpics,
    hideClosed: typeof r.hideClosed === 'boolean' ? r.hideClosed : DEFAULT_VIEW.hideClosed,
    groupByMilestone: r.groupByMilestone === true,
  };
  if (typeof r.epic === 'string' && r.epic) v.epic = r.epic;
  if (typeof r.milestone === 'string' && r.milestone) v.milestone = r.milestone;
  return options ? pruneView(v, options) : v;
}
