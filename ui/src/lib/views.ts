import type { BeadCard, Epic } from '../../../src/cockpit/model.ts';
import { CRITERION_FORM, STORY_FORM, captureProblems } from '../../../src/core/facts.ts';
import { MILESTONE_TYPE, isDueDate } from '../../../src/core/milestones.ts';
import { isRepoLabelName } from '../../../src/core/naming.ts';
import type { Stage } from '../../../src/core/stage.ts';
import type { ColumnKey } from './format.ts';

/* ---------- sidebar ---------- */

/** The sidebar's views (ADR 0030): VS Code style, collapsed to icons by default. Settings sits at its foot. */
export const SIDEBAR_VIEWS = [
  { view: 'board', label: 'Board', place: 'top' },
  { view: 'epics', label: 'Epics', place: 'top' },
  { view: 'milestones', label: 'Milestones', place: 'top' },
  { view: 'settings', label: 'Settings', place: 'foot' },
] as const;
export type SidebarView = (typeof SIDEBAR_VIEWS)[number]['view'];

/** How many beads wait for their spec to be approved. */
export const approveCount = (cards: Pick<BeadCard, 'awaitingApproval'>[]): number => cards.filter((c) => c.awaitingApproval).length;

/** The count a sidebar view shows: the beads to approve, on Board. None at zero. */
export function navCount(view: SidebarView, toApprove: number | undefined): { n: number; title: string } | undefined {
  return view === 'board' && toApprove ? { n: toApprove, title: `${toApprove} to approve` } : undefined;
}

/**
 * The sidebar is pinned open (the toggle, remembered) or only expanded while the pointer is over it (peek). A
 * toggle in a terminal is ignored: Ctrl+B is the shell's there. A toggle while only peeking closes it.
 */
export function sidebarToggle(s: { pinned: boolean; peek: boolean }, open: boolean, inTerminal: boolean): { pinned: boolean; peek: boolean } {
  if (inTerminal) return s;
  if (s.peek && !s.pinned && !open) return { pinned: false, peek: false };
  return { pinned: open, peek: false };
}

/**
 * The toggle in the sidebar's footer flips the pin. The pointer is on the sidebar to reach it, so the sidebar is
 * usually hover-expanded when clicked: that click pins it. Unpinning ends the hover expansion too, so it collapses at once.
 */
export function sidebarPinToggle(s: { pinned: boolean; peek: boolean }): { pinned: boolean; peek: boolean } {
  return { pinned: !s.pinned, peek: false };
}

export const SIDEBAR_KEY = 'strand.sidebar.open';

/** Collapsed unless the viewer expanded it last time. Storage can throw (private window, blocked site data). */
export function readSidebarOpen(storage?: Pick<Storage, 'getItem'>): boolean {
  try {
    return (storage ?? localStorage).getItem(SIDEBAR_KEY) === 'true';
  } catch {
    return false;
  }
}

/* ---------- epics ---------- */

export type SegmentKey = 'closed' | 'inProgress' | 'ready' | 'blocked' | 'other';
export type Segment = { key: SegmentKey; label: string; n: number; pct: number };

const SEGMENT_LABELS: Record<SegmentKey, string> = {
  closed: 'closed',
  inProgress: 'in progress',
  ready: 'ready',
  blocked: 'blocked',
  other: 'other',
};

/**
 * Progress bar segments from the model's counts over the child count. Children the counts do not cover
 * (e.g. open but waiting on a gate) show as "other", so the bar always sums to the child count.
 */
export function epicSegments(e: Pick<Epic, 'counts' | 'total'>): Segment[] {
  const { closed, inProgress, ready, blocked } = e.counts;
  const counted = closed + inProgress + ready + blocked;
  const total = Math.max(e.total, counted);
  const other = total - counted;
  const raw: [SegmentKey, number][] = [['closed', closed], ['inProgress', inProgress], ['ready', ready], ['blocked', blocked], ['other', other]];
  return raw
    .filter(([, n]) => n > 0)
    .map(([key, n]) => ({ key, label: SEGMENT_LABELS[key], n, pct: total ? (n / total) * 100 : 0 }));
}

/**
 * The epic or milestone the page shows: the one named in the route, else `stay`, the one it showed last without a name
 * (another one may sort first by now), else the first.
 */
export function selectedEpic<T extends { id: string }>(list: readonly T[], id: string | undefined, stay?: string): T | undefined {
  const find = (x: string | undefined) => (x ? list.find((e) => e.id === x) : undefined);
  return find(id) ?? find(stay) ?? list[0];
}

/* ---------- drag to Specify ---------- */

/** The `dataTransfer` type the board sets. A drop is accepted only when it is present. */
export const BEAD_DRAG_TYPE = 'application/x-strand-bead';

/** Whether a drag carries a card from this board (text and files dragged in from elsewhere do not). */
export const hasBeadDrag = (types: readonly string[]): boolean => types.includes(BEAD_DRAG_TYPE);

export type DropVerdict = { ok: true; action: 'specify' | 'release' | 'enqueue' | 'dequeue' } | { ok: false; reason: string };

const NOT_ALLOWED: Record<ColumnKey, string> = {
  backlog: 'Only a Specify bead can go back to Backlog.',
  queued: 'Only a Backlog bead can be queued.',
  specify: 'Only a Backlog bead can start specifying.',
  build: 'Build starts when you approve the spec.',
  verify: 'Verify starts when every criterion is verified.',
  review: 'Review starts when the PR is open and CI is green.',
  done: 'A bead closes when its PR merges.',
};

/**
 * What dropping `card` on column `to` does. The one place that decides: the board and the buttons ask here.
 * A stage is derived from facts, so only two moves exist: Backlog to Specify (start the session, which claims
 * the bead) and Specify to Backlog (release the claim, when no session is live). `live` is whether the
 * bead has a live terminal. The server checks both again.
 */
export function dropVerdict(card: Pick<BeadCard, 'stage' | 'held'>, to: ColumnKey, live: boolean, queued = false): DropVerdict {
  const from: ColumnKey = queued && card.stage === 'backlog' ? 'queued' : card.stage;
  if (from === to) return { ok: false, reason: '' };
  if (card.held) return { ok: false, reason: 'This bead is on hold.' };
  if (from === 'backlog' && to === 'queued') return { ok: true, action: 'enqueue' };
  if (from === 'queued' && to === 'backlog') return { ok: true, action: 'dequeue' };
  // Queued or not, a Backlog bead can start now; the queue drops it once it is claimed.
  if (card.stage === 'backlog' && to === 'specify') return { ok: true, action: 'specify' };
  if (card.stage === 'specify' && to === 'backlog') {
    return live ? { ok: false, reason: 'Stop the session first.' } : { ok: true, action: 'release' };
  }
  return { ok: false, reason: NOT_ALLOWED[to] };
}

/* ---------- new bead ---------- */

export const TYPE_GROUPS = [
  ['Code', ['feature', 'bug', 'task', 'chore', 'spike']],
  ['Playbooks', ['supplier-spec', 'security-review', 'eula-review', 'dpia', 'deck', 'rfc', 'decision', 'incident', 'retro']],
  ['Container', ['epic']],
] as const;

export const ALL_TYPES: readonly string[] = TYPE_GROUPS.flatMap(([, ts]) => ts);

export const PRIORITIES = [
  [0, 'P0 critical'],
  [1, 'P1 high'],
  [2, 'P2 normal'],
  [3, 'P3 low'],
  [4, 'P4 backlog'],
] as const;

/** Longest title the server accepts: the 60-character rule in captureProblems (src/core/facts.ts). */
export const TITLE_MAX = 60;

/** Suggestions only: a bead may be created with no description or criteria, and they are checked at approval. */
export const DESCRIPTION_PLACEHOLDER = STORY_FORM;
export const ACCEPTANCE_PLACEHOLDER = CRITERION_FORM;

/** The empty option of the Parent epic select. */
export const NO_PARENT_OPTION = '(none)';

export const NO_REPO_NOTE = 'No repo: this bead cannot start a session until one is set.';

/** `repos` is in the order they were ticked: the first is the primary repo, the rest are context folders. */
export type NewBeadForm = { title: string; type: string; priority: number; repos: string[]; parent: string; milestone: string; description: string; acceptance: string; /** A milestone's due date, `YYYY-MM-DD`, or empty. */ due: string; /** An epic's colour (EPIC_COLOURS), or empty for automatic. */ colour: string };
export type NewBeadErrors = Partial<Record<'due' | 'title' | 'type' | 'priority' | 'repos' | 'parent' | 'description' | 'acceptance', string>>;
export type ValidBead = {
  title: string;
  type: string;
  priority: number;
  repo?: string;
  context?: string[];
  parent?: string;
  milestone?: string;
  description?: string;
  acceptance?: string;
  due?: string;
  colour?: string;
};

export const emptyForm = (type = 'feature'): NewBeadForm => ({ title: '', type, priority: 2, repos: [], parent: '', milestone: '', description: '', acceptance: '', due: '', colour: '' });

/** Whether any field differs from a fresh form for `type` (a stray backdrop click must not throw input away). */
export function formTouched(f: NewBeadForm, type?: string): boolean {
  const e = emptyForm(type);
  return (Object.keys(e) as (keyof NewBeadForm)[]).some((k) => JSON.stringify(f[k]) !== JSON.stringify(e[k]));
}

/** Which form field a capture or spec message (from src/core/facts.ts) belongs to. */
export function fieldOf(problem: string): 'title' | 'parent' | 'description' | 'acceptance' {
  if (problem.startsWith('title')) return 'title';
  if (problem.startsWith('description')) return 'description';
  if (problem.startsWith('needs a parent')) return 'parent';
  return 'acceptance';
}

/** Client-side mirror of src/core/create-bead.ts and the capture rules; the server stays the authority. */
export function validateNewBead(f: NewBeadForm): { ok: ValidBead } | { errors: NewBeadErrors } {
  const errors: NewBeadErrors = {};
  const title = f.title.trim();
  if (!title) errors.title = 'Title is required';
  else if (title.length > TITLE_MAX) errors.title = `Title is too long (${TITLE_MAX} characters at most)`;
  if (!ALL_TYPES.includes(f.type) && f.type !== MILESTONE_TYPE) errors.type = `Unknown type ${f.type}`;
  if (!Number.isInteger(f.priority) || f.priority < 0 || f.priority > 4) errors.priority = 'Priority must be P0–P4';
  if (f.due && !isDueDate(f.due)) errors.due = 'Pick a date, or leave it empty.';
  const bad = f.repos.find((r) => !isRepoLabelName(r));
  if (bad !== undefined) errors.repos = `Not a repo folder name: ${bad}`;
  const description = f.description.trim();
  const acceptance = f.acceptance.trim();
  const parent = f.parent.trim();
  for (const p of captureProblems({ title, type: f.type, parent })) {
    const k = fieldOf(p);
    if (k === 'title' || k === 'parent') errors[k] ??= p;
  }
  if (Object.keys(errors).length) return { errors };
  const ok: ValidBead = { title, type: f.type, priority: f.priority };
  const [repo, ...context] = f.repos;
  if (repo) ok.repo = repo;
  if (context.length) ok.context = context;
  if (description) ok.description = description;
  if (acceptance) ok.acceptance = acceptance;
  if (parent) ok.parent = parent;
  if (f.milestone) ok.milestone = f.milestone;
  if (f.due) ok.due = f.due;
  if (f.colour && f.type === 'epic') ok.colour = f.colour;
  return { ok };
}

/* ---------- repos control ---------- */

/**
 * A repo list is the primary then the context folders. A leading empty entry (NO_PRIMARY) means there is no
 * primary: a bead with `context:` labels and no `repo:` label.
 */
export const NO_PRIMARY = '';

export const NEEDS_PRIMARY = 'Make one repo the primary before saving: context folders need a primary repo.';

/** Tick or untick a repo. Ticked repos keep the order they were ticked in, so the first one left is the primary. */
export function toggleRepo(repos: readonly string[], name: string): string[] {
  const next = repos.includes(name) ? repos.filter((r) => r !== name) : [...repos, name];
  return next.every((r) => r === NO_PRIMARY) ? [] : next;
}

/** Make a ticked repo the primary (first); the others keep their order. */
export function makePrimary(repos: readonly string[], name: string): string[] {
  if (name === NO_PRIMARY || !repos.includes(name)) return [...repos];
  return [name, ...repos.filter((r) => r !== name && r !== NO_PRIMARY)];
}

/** Whether the list has context folders but no primary repo. */
export const lacksPrimary = (repos: readonly string[]): boolean => repos[0] === NO_PRIMARY && repos.length > 1;

/** The repos whose name contains the filter text, ignoring case. */
export function filterRepos(all: readonly string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  return q ? all.filter((r) => r.toLowerCase().includes(q)) : [...all];
}
