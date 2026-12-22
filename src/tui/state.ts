// The TUI's state and what each event does to it. Pure: `update` gives the next state and the effects to run.
import type { Brief } from '../cli/commands/brief.ts';
import type { BeadCard, BeadDetail, Board, Epic, Milestone } from '../cockpit/model.ts';
import type { TerminalInfo } from '../host/terminal-api.ts';
import { DEFAULT_VIEW, type ViewState } from '../../ui/src/lib/filter.ts';
import { approveState, requestChangesProblem } from '../../ui/src/lib/detail.ts';
import { dueText } from '../../ui/src/lib/milestones.ts';
import { sessionButtons } from '../../ui/src/lib/terminal.ts';
import { ALL_TYPES, NO_PARENT_OPTION, PRIORITIES, emptyForm, filterRepos, formTouched, toggleRepo, validateNewBead, type NewBeadErrors, type NewBeadForm, type ValidBead } from '../../ui/src/lib/views.ts';
import { editKey, editOf, type Edit } from './edit.ts';
import { isChar, type Key } from './keys.ts';
import { bodyRows, detailLines, helpLines, pageRows, rowsOf, textCols } from './views.ts';

export const VIEWS = ['brief', 'board', 'epics', 'milestones', 'review'] as const;
export type View = (typeof VIEWS)[number];
export const TABS = ['story', 'criteria', 'spec', 'activity'] as const;
export type Tab = (typeof TABS)[number];

/** One refresh of everything the views show, all from one `bd list`. */
export type Data = { board: Board; brief: Brief; epics: Epic[]; milestones: Milestone[]; review: BeadCard[]; queue: string[]; repos: string[]; at: number };

/** A bead's detail with the terminals of the desktop app's session host. */
export type Opened = { detail: BeadDetail; terminals: TerminalInfo[]; hostProblem?: string };

export type StartMode = { mode: 'work' | 'specify'; sessionId?: undefined } | { mode: 'resume'; sessionId: string };

export type Effect =
  | { do: 'refresh' }
  | { do: 'open'; id: string }
  | { do: 'approve'; id: string; version: string }
  | { do: 'changes'; id: string; note: string }
  | { do: 'create'; bead: ValidBead }
  /** `sure`: the engineer has said yes to a second session beside a live one. */
  | { do: 'start'; id: string; start: StartMode; sure?: boolean }
  | { do: 'redraw' }
  | { do: 'suspend' }
  | { do: 'quit' };

export type PickItem = { value: string; label: string };
export type FormField = keyof NewBeadForm | 'create';
export const FORM_FIELDS: readonly FormField[] = ['title', 'description', 'acceptance', 'type', 'priority', 'parent', 'milestone', 'repos', 'create'];
type TextField = 'title' | 'description' | 'acceptance';
const isText = (f: FormField): f is TextField => f === 'title' || f === 'description' || f === 'acceptance';

export type Picker = { title: string; items: PickItem[]; query: string; index: number };
export type Overlay =
  | { kind: 'help'; top: number }
  | { kind: 'confirm'; title: string; lines: string[]; yes: string; effect: Effect; shown?: boolean }
  | { kind: 'resume'; id: string; pick: Picker }
  | { kind: 'note'; id: string; edit: Edit; error?: string }
  | { kind: 'form'; form: NewBeadForm; field: number; edits: Record<TextField, Edit>; errors: NewBeadErrors; error?: string; pick?: Picker }
  | { kind: 'filter'; edit: Edit }
  /** Text would be lost: ask first. `quit` when it was Ctrl+C. */
  | { kind: 'discard'; over: Overlay; quit: boolean; shown?: boolean };

export type OpenBead = {
  id: string;
  tab: Tab;
  top: number;
  opened?: Opened;
  problem?: string;
  /** The tab whose text has been on screen since it was opened. */
  shown?: Tab;
  /** Tabs whose text changed while the bead was open, and which the engineer has not looked at since. */
  unread?: Tab[];
  /** An unread tab the engineer has just turned to or moved in: read once it is on screen. */
  look?: Tab;
  /** What changed, said until the bead is left or approved. */
  news?: string;
};

export type State = {
  cols: number;
  rows: number;
  view: View;
  /** Per view: the selected row's key and the first line shown. */
  lists: Record<View, { key?: string; top: number }>;
  /** Folded epics and milestones, by row key. */
  folded: string[];
  /** The Board's and the Epics' filter, with the cockpit's rules and defaults. */
  filter: ViewState;
  data?: Data;
  loading: boolean;
  /** Why the last refresh failed; the older data stays on screen. */
  problem?: string;
  bead?: OpenBead;
  over?: Overlay;
  message?: { kind: 'good' | 'warn' | 'bad'; text: string };
  /** A write is under way: what it is. Only moving around and quitting work meanwhile. */
  busy?: string;
};

export type Event =
  | { type: 'key'; key: Key }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'loading' }
  | { type: 'data'; data: Data }
  | { type: 'data-failed'; problem: string }
  | { type: 'opened'; id: string; opened: Opened }
  | { type: 'open-failed'; id: string; problem: string }
  /** A write or a session ended well. `created` is a new bead's id. */
  | { type: 'done'; text: string; warn?: boolean; created?: string }
  | { type: 'failed'; text: string }
  | { type: 'ask'; title: string; lines: string[]; yes: string; effect: Effect }
  | { type: 'notice'; text: string }
  /** The frame of the state as it is now has been written to the terminal. */
  | { type: 'painted' };

export const MIN_COLS = 40;
export const MIN_ROWS = 12;
export const tooSmall = (s: Pick<State, 'cols' | 'rows'>): boolean => s.cols < MIN_COLS || s.rows < MIN_ROWS;

export function initialState(cols: number, rows: number): State {
  const at = () => ({ top: 0 });
  return { cols, rows, view: 'brief', lists: { brief: at(), board: at(), epics: at(), milestones: at(), review: at() }, folded: [], filter: DEFAULT_VIEW, loading: true };
}

/* ---------- keys ---------- */

type Command =
  | 'view-1' | 'view-2' | 'view-3' | 'view-4' | 'view-5' | 'next' | 'previous' | 'up' | 'down' | 'page-up' | 'page-down' | 'first' | 'last'
  | 'open' | 'fold' | 'fold-all' | 'closed' | 'filter' | 'back' | 'start' | 'resume' | 'approve' | 'changes' | 'new' | 'refresh' | 'help' | 'suspend' | 'quit';
type Where = 'all' | 'list' | 'bead';
export type Binding = { command: Command; keys: string[]; show: string; help: string; where: Where };

/** Every command with its keys: the one place both the key handling and the ? page read. */
export const BINDINGS: readonly Binding[] = [
  { command: 'view-1', keys: ['1'], show: '1', help: 'Brief', where: 'all' },
  { command: 'view-2', keys: ['2'], show: '2', help: 'Board', where: 'all' },
  { command: 'view-3', keys: ['3'], show: '3', help: 'Epics', where: 'all' },
  { command: 'view-4', keys: ['4'], show: '4', help: 'Milestones', where: 'all' },
  { command: 'view-5', keys: ['5'], show: '5', help: 'Review queue', where: 'all' },
  { command: 'next', keys: ['tab', 'right', 'l'], show: 'Tab Right l', help: 'Next view, or next tab of a bead', where: 'all' },
  { command: 'previous', keys: ['shift-tab', 'left', 'h'], show: 'Shift+Tab Left h', help: 'Previous view or tab', where: 'all' },
  { command: 'up', keys: ['up', 'k'], show: 'Up k', help: 'Up', where: 'all' },
  { command: 'down', keys: ['down', 'j'], show: 'Down j', help: 'Down', where: 'all' },
  { command: 'page-up', keys: ['pgup', 'ctrl-b', 'ctrl-u'], show: 'PgUp Ctrl+B', help: 'A page up', where: 'all' },
  { command: 'page-down', keys: ['pgdn', 'ctrl-f', 'ctrl-d'], show: 'PgDn Ctrl+F', help: 'A page down', where: 'all' },
  { command: 'first', keys: ['home', 'g'], show: 'Home g', help: 'To the start', where: 'all' },
  { command: 'last', keys: ['end', 'G'], show: 'End G', help: 'To the end', where: 'all' },
  { command: 'new', keys: ['n'], show: 'n', help: 'New bead', where: 'all' },
  { command: 'refresh', keys: ['R', 'ctrl-l'], show: 'R Ctrl+L', help: 'Refresh now (it refreshes every 15 s)', where: 'all' },
  { command: 'help', keys: ['?'], show: '?', help: 'These keys', where: 'all' },
  { command: 'suspend', keys: ['ctrl-z'], show: 'Ctrl+Z', help: 'Back to the shell for now (not on Windows)', where: 'all' },
  { command: 'quit', keys: ['q', 'ctrl-c'], show: 'q Ctrl+C', help: 'Quit', where: 'all' },
  { command: 'open', keys: ['enter'], show: 'Enter', help: 'Open the bead', where: 'list' },
  { command: 'fold', keys: [' '], show: 'Space', help: 'Fold or unfold an epic or milestone', where: 'list' },
  { command: 'fold-all', keys: ['z'], show: 'z', help: 'Fold or unfold all', where: 'list' },
  { command: 'closed', keys: ['x'], show: 'x', help: 'Show or hide closed beads (Board, Epics)', where: 'list' },
  { command: 'filter', keys: ['/'], show: '/', help: 'Filter by id or title (Board, Epics)', where: 'list' },
  { command: 'back', keys: ['esc', 'backspace'], show: 'Esc', help: 'Back to the list, or clear the filter', where: 'all' },
  { command: 'start', keys: ['s'], show: 's', help: 'Start a Claude session: Specify from Backlog, else work', where: 'bead' },
  { command: 'resume', keys: ['r'], show: 'r', help: 'Resume a session', where: 'bead' },
  { command: 'approve', keys: ['a'], show: 'a', help: 'Approve the spec (asks first)', where: 'bead' },
  { command: 'changes', keys: ['c'], show: 'c', help: 'Request changes to the spec', where: 'bead' },
];

export function commandFor(key: Key, where: 'list' | 'bead'): Command | undefined {
  return BINDINGS.find((b) => (b.where === 'all' || b.where === where) && b.keys.includes(key.name))?.command;
}

/* ---------- update ---------- */

const READING = 'Still reading the bead.';

export type Step = { state: State; effects: Effect[] };
const only = (state: State, ...effects: Effect[]): Step => ({ state, effects });

export function update(s: State, e: Event): Step {
  const step = apply(s, e);
  return { ...step, state: settle(s, step.state) };
}

function apply(s: State, e: Event): Step {
  switch (e.type) {
    case 'key':
      return s.over ? overlayKey({ ...s, message: undefined }, s.over, e.key) : command(s, e.key);
    case 'resize':
      return only({ ...s, cols: e.cols, rows: e.rows });
    case 'loading':
      return only({ ...s, loading: true });
    case 'data':
      return only({ ...s, data: e.data, loading: false, problem: undefined });
    case 'data-failed':
      return only({ ...s, loading: false, problem: e.problem });
    case 'opened':
      if (s.bead?.id !== e.id) return only(s);
      return only(withDetail(s, s.bead, e.opened));
    case 'open-failed':
      return only(s.bead?.id === e.id ? { ...s, bead: { ...s.bead, problem: e.problem } } : s);
    case 'done': {
      const next: State = { ...s, busy: undefined, over: undefined, message: { kind: e.warn ? 'warn' : 'good', text: e.text } };
      // A new bead opens, as its card does in the cockpit.
      if (e.created) return only({ ...next, bead: { id: e.created, tab: 'story', top: 0 } }, { do: 'open', id: e.created });
      return only(next);
    }
    case 'failed': {
      const next: State = { ...s, busy: undefined };
      // The text typed stays, with the reason beside it.
      if (s.over?.kind === 'form' || s.over?.kind === 'note') return only({ ...next, over: { ...s.over, error: e.text } });
      return only({ ...next, over: undefined, message: { kind: 'bad', text: e.text } });
    }
    case 'ask':
      return only({ ...s, busy: undefined, over: { kind: 'confirm', title: e.title, lines: e.lines, yes: e.yes, effect: e.effect } });
    case 'painted':
      return only(painted(s));
    case 'notice':
      return only({ ...s, message: { kind: 'warn', text: e.text } });
  }
}

/** What of the spec each tab shows. */
const SPEC_TABS: [Tab, string, (d: BeadDetail) => string][] = [
  ['story', 'story', (d) => `${d.title}\n${d.description ?? ''}`],
  ['criteria', 'criteria', (d) => d.acceptance ?? ''],
  ['spec', 'spec', (d) => d.design ?? ''],
];

/**
 * A newer reading of the open bead. When a refresh brings another text to approve than the one the engineer had, that
 * is said, and `a` wants a new look at it. Nothing else in the bead is news, and neither is any change after approval.
 */
function withDetail(s: State, b: OpenBead, opened: Opened): State {
  const message = s.message?.text === READING ? undefined : s.message;
  const next: State = { ...s, message, bead: { ...b, opened, problem: undefined } };
  const d = opened.detail;
  if (d.planApprovedAt || d.status === 'closed') return { ...next, bead: { ...next.bead!, unread: undefined, look: undefined, news: undefined } };
  const old = b.opened?.detail;
  const changed = old ? SPEC_TABS.filter(([, , text]) => text(old) !== text(d)) : [];
  if (changed.length === 0) return next;
  const unread = TABS.filter((t) => b.unread?.includes(t) || changed.some(([tab]) => tab === t));
  const names = SPEC_TABS.filter(([tab]) => unread.includes(tab)).map(([, name]) => name);
  const news = `The ${names.join(' and the ')} changed while you had this bead open. Look again before you approve.`;
  // A question about the older text would only be refused.
  const over = s.over?.kind === 'confirm' && s.over.effect.do === 'approve' ? undefined : s.over;
  return { ...next, over, bead: { ...next.bead!, unread, look: undefined, news } };
}

/** A frame is on screen: what it shows has been seen. The same state when that is no news. */
function painted(s: State): State {
  if (tooSmall(s)) return s;
  if (s.over) return (s.over.kind === 'confirm' || s.over.kind === 'discard') && !s.over.shown ? { ...s, over: { ...s.over, shown: true } } : s;
  const b = s.bead;
  if (!b?.opened) return s;
  const read = b.look === b.tab && b.unread?.includes(b.tab);
  if (!read && b.shown === b.tab) return s;
  return { ...s, bead: { ...b, shown: b.tab, look: undefined, unread: read ? b.unread!.filter((t) => t !== b.tab) : b.unread } };
}

const turn = <T>(list: readonly T[], at: T, by: number): T => list[(list.indexOf(at) + by + list.length) % list.length]!;
const say = (s: State, text: string, kind: 'warn' | 'bad' = 'warn'): Step => only({ ...s, message: { kind, text } });
/** Turn to a tab from its start: a look at it, once it is on screen. */
const toTab = (b: OpenBead, tab: Tab): OpenBead => ({ ...b, tab, top: 0, shown: b.shown === tab ? tab : undefined, look: tab });
const toView = (s: State, view: View): Step => only({ ...s, view, bead: undefined });

function command(was: State, key: Key): Step {
  const s: State = { ...was, message: undefined };
  const c = commandFor(key, s.bead ? 'bead' : 'list');
  if (c === undefined) return only(s);
  if (c === 'quit') return only(s, { do: 'quit' });
  if (c === 'suspend') return only(s, { do: 'suspend' });
  // Nothing can be read on a terminal this small, so nothing is started or changed from it.
  if (tooSmall(s)) return only(s);
  if (c === 'help') return only({ ...s, over: { kind: 'help', top: 0 } });
  if (c === 'refresh') return only(s, { do: 'redraw' }, { do: 'refresh' });
  if (c.startsWith('view-')) return toView(s, VIEWS[Number(c.slice(5)) - 1]!);
  if (c === 'next' || c === 'previous') {
    const by = c === 'next' ? 1 : -1;
    if (s.bead) return only({ ...s, bead: toTab(s.bead, turn(TABS, s.bead.tab, by)) });
    return toView(s, turn(VIEWS, s.view, by));
  }
  if (c === 'new') return s.busy ? say(s, s.busy) : only({ ...s, over: newForm() });
  return s.bead ? beadCommand(s, s.bead, c) : listCommand(s, c);
}

const MOVES: Partial<Record<Command, (page: number) => number>> = {
  up: () => -1,
  down: () => 1,
  'page-up': (p) => -p,
  'page-down': (p) => p,
  first: () => -Infinity,
  last: () => Infinity,
};
const clamp = (n: number, max: number): number => Math.max(0, Math.min(n, max));

function listCommand(s: State, c: Command): Step {
  const rows = rowsOf(s);
  const at = s.lists[s.view];
  const row = rows.find((r) => r.key === at.key);
  const move = MOVES[c];
  if (move) {
    const keys = rows.flatMap((r) => (r.key === undefined ? [] : [r.key]));
    const by = move(Math.max(1, bodyRows(s) - 1));
    const next = keys[clamp(keys.indexOf(at.key!) + by, keys.length - 1)];
    // Above the first bead there may be a heading: going to the start shows it.
    return only({ ...s, lists: { ...s.lists, [s.view]: { key: next, top: next === keys[0] ? 0 : at.top } } });
  }
  const filters = s.view === 'board' || s.view === 'epics';
  switch (c) {
    case 'open':
      return row?.bead === undefined ? only(s) : only({ ...s, bead: { id: row.bead, tab: 'story', top: 0 } }, { do: 'open', id: row.bead });
    case 'fold':
      if (!row?.folds) return only(s);
      return only({ ...s, folded: s.folded.includes(row.folds) ? s.folded.filter((k) => k !== row.folds) : [...s.folded, row.folds], lists: { ...s.lists, [s.view]: { ...at, key: row.folds } } });
    case 'fold-all': {
      const all = [...new Set(rows.flatMap((r) => r.folds ?? []))];
      const open = all.some((k) => !s.folded.includes(k));
      return only({ ...s, folded: open ? [...new Set([...s.folded, ...all])] : s.folded.filter((k) => !all.includes(k)), lists: { ...s.lists, [s.view]: { ...at, key: row?.folds ?? at.key } } });
    }
    case 'closed':
      return filters ? only({ ...s, filter: { ...s.filter, hideClosed: !s.filter.hideClosed } }) : say(s, 'Only the Board and Epics hide closed beads.');
    case 'filter':
      return filters ? only({ ...s, over: { kind: 'filter', edit: editOf(s.filter.text) } }) : say(s, 'Only the Board and Epics have a filter.');
    case 'back':
      return only({ ...s, filter: { ...s.filter, text: '' } });
    default:
      return only(s);
  }
}

function beadCommand(s: State, b: OpenBead, c: Command): Step {
  const move = MOVES[c];
  if (move) return only({ ...s, bead: { ...b, look: b.tab, top: clamp(b.top + move(Math.max(1, bodyRows(s) - 1)), detailLines(s).length) } });
  if (c === 'back') return only({ ...s, bead: undefined });
  if (s.busy) return say(s, s.busy);
  if (!b.opened) return say(s, b.problem ? 'The bead could not be read. Press R to try again.' : READING);
  const { detail: d, terminals } = b.opened;
  const buttons = sessionButtons(d, terminals, true);
  const noSession = d.status === 'closed' ? 'This bead is closed.' : buttons.stop ? 'A session of this bead runs in the desktop app. Work with it there, or stop it there first.' : undefined;
  switch (c) {
    case 'start':
      if (noSession) return say(s, noSession);
      return only({ ...s, busy: 'Starting the session' }, { do: 'start', id: d.id, start: { mode: buttons.specify ? 'specify' : 'work' } });
    case 'resume':
      if (noSession) return say(s, noSession);
      if (buttons.resume.length === 0) return say(s, 'This bead has no session to resume. Press s to start one.');
      return only({ ...s, over: { kind: 'resume', id: d.id, pick: { title: `Resume a session of ${d.id}`, items: buttons.resume.map((r) => ({ value: r.sessionId, label: r.label })), query: '', index: 0 } } });
    case 'approve': {
      const a = approveState(d);
      if (!a.show) return say(s, d.planApprovedAt ? 'This spec is approved already.' : 'Only a bead in Specify can be approved.');
      // The reasons are listed on this tab.
      if (a.disabled) return only({ ...s, bead: b.tab === 'criteria' ? b : toTab(b, 'criteria'), message: { kind: 'warn', text: `Not ready to approve: ${a.reasons[0]}` } });
      // What changed since must be looked at first.
      const unread = b.unread?.[0];
      if (unread) return only({ ...s, bead: toTab(b, unread), message: { kind: 'warn', text: `The ${unread} changed. Check it, then press a again to approve.` } });
      // The criteria or the spec must have been on screen before the question about them.
      if ((b.tab !== 'criteria' && b.tab !== 'spec') || b.shown !== b.tab) return only({ ...s, bead: b.tab === 'spec' ? b : toTab(b, 'criteria'), message: { kind: 'warn', text: 'Check the criteria, then press a again to approve.' } });
      const n = d.criteria.length;
      // The title last: it may be long, and on a small screen the end is cut.
      const lines = [`${n} acceptance ${n === 1 ? 'criterion' : 'criteria'}. After this, Claude may build it.`, ...(d.wipWarning ? ['', d.wipWarning] : []), '', d.title];
      return only({ ...s, over: { kind: 'confirm', title: `Approve the spec of ${d.id}?`, lines, yes: 'approve', effect: { do: 'approve', id: d.id, version: d.version } } });
    }
    case 'changes':
      if (!approveState(d).show) return say(s, 'Changes can be requested while a bead is in Specify.');
      return only({ ...s, over: { kind: 'note', id: d.id, edit: editOf() } });
    default:
      return only(s);
  }
}

/* ---------- overlays ---------- */

const newForm = (): Overlay => ({ kind: 'form', form: emptyForm(), field: 0, edits: { title: editOf(), description: editOf(), acceptance: editOf() }, errors: {} });

/** Text that closing the overlay would lose. */
const touched = (o: Overlay): boolean => (o.kind === 'note' ? o.edit.text.trim() !== '' : o.kind === 'form' && formTouched(o.form));

const BUSY: Partial<Record<Effect['do'], string>> = { approve: 'Approving', changes: 'Sending', create: 'Creating the bead', start: 'Starting the session' };
/** Start a write: the state says what runs, so it is not started twice. */
const run = (s: State, effect: Effect): Step => only({ ...s, busy: BUSY[effect.do] }, effect);

function overlayKey(s: State, o: Overlay, k: Key): Step {
  const show = (over: Overlay | undefined): Step => only({ ...s, over });
  if (k.name === 'ctrl-z') return only(s, { do: 'suspend' });
  // A y typed before the question was on screen answers something the engineer has not read.
  if (k.name === 'y' && (o.kind === 'confirm' || o.kind === 'discard') && (!o.shown || tooSmall(s))) return only(s);
  if (o.kind === 'discard') {
    if (k.name === 'y' || k.name === 'ctrl-c') return o.quit || k.name === 'ctrl-c' ? only({ ...s, over: undefined }, { do: 'quit' }) : show(undefined);
    return k.name === 'n' || k.name === 'esc' ? show(o.over) : only(s);
  }
  if (k.name === 'ctrl-c') return touched(o) && !s.busy ? show({ kind: 'discard', over: o, quit: true }) : only(s, { do: 'quit' });
  if (s.busy || tooSmall(s)) return only(s);
  switch (o.kind) {
    case 'help': {
      const by = ({ up: -1, k: -1, down: 1, j: 1, pgup: -pageRows(s), pgdn: pageRows(s), ' ': pageRows(s) } as Record<string, number>)[k.name];
      if (by !== undefined) return show({ ...o, top: clamp(o.top + by, Math.max(0, helpLines(s).length - pageRows(s))) });
      return ['esc', '?', 'q', 'enter', 'backspace'].includes(k.name) ? show(undefined) : only(s);
    }
    case 'confirm':
      // Enter is no yes: it is too easy to press by habit.
      if (k.name === 'y') return run({ ...s, over: undefined }, o.effect);
      return k.name === 'n' || k.name === 'esc' ? show(undefined) : only(s);
    case 'resume': {
      if (k.name === 'esc') return show(undefined);
      if (k.name === 'enter') {
        const item = picked(o.pick)[o.pick.index];
        return item ? run({ ...s, over: undefined }, { do: 'start', id: o.id, start: { mode: 'resume', sessionId: item.value } }) : only(s);
      }
      return show({ ...o, pick: pickKey(o.pick, k) });
    }
    case 'filter': {
      if (k.name === 'enter') return show(undefined);
      if (k.name === 'esc') return only({ ...s, over: undefined, filter: { ...s.filter, text: '' } });
      const edit = editKey(o.edit, k, { multi: false, cols: textCols(s) });
      return edit ? only({ ...s, over: { ...o, edit }, filter: { ...s.filter, text: edit.text } }) : only(s);
    }
    case 'note': {
      if (k.name === 'esc') return show(touched(o) ? { kind: 'discard', over: o, quit: false } : undefined);
      if (k.name === 'ctrl-s') {
        const error = requestChangesProblem(o.edit.text);
        return error ? show({ ...o, error }) : run(s, { do: 'changes', id: o.id, note: o.edit.text.trim() });
      }
      const edit = editKey(o.edit, k, { multi: true, cols: textCols(s) });
      return edit ? show({ ...o, edit, error: undefined }) : only(s);
    }
    case 'form':
      return formKey(s, o, k);
  }
}

/** The items a picker shows: those whose text contains what was typed. */
export function picked(p: Picker): PickItem[] {
  const q = p.query.trim().toLowerCase();
  return q ? p.items.filter((i) => i.label.toLowerCase().includes(q)) : p.items;
}

/** Moving and typing in a picker. Enter and Escape are the caller's. */
function pickKey(p: Picker, k: Key): Picker {
  const last = picked(p).length - 1;
  const move: Record<string, number> = { up: -1, down: 1, pgup: -10, pgdn: 10, home: -Infinity, end: Infinity };
  if (k.name in move) return { ...p, index: clamp(p.index + move[k.name]!, last) };
  if (k.name === 'backspace') return { ...p, query: p.query.slice(0, -1), index: 0 };
  return isChar(k) ? { ...p, query: p.query + k.name, index: 0 } : p;
}

type Form = Extract<Overlay, { kind: 'form' }>;

/** The choices of a form field, from the last refresh, as the cockpit's New bead dialog lists them. */
function choices(s: State, form: NewBeadForm, field: FormField): Omit<Picker, 'query'> | undefined {
  const list = (title: string, items: PickItem[], value: string) => ({ title, items, index: Math.max(0, items.findIndex((i) => i.value === value)) });
  switch (field) {
    case 'type':
      return list('Type', ALL_TYPES.map((t) => ({ value: t, label: t })), form.type);
    case 'priority':
      return list('Priority', PRIORITIES.map(([n, label]) => ({ value: String(n), label })), String(form.priority));
    case 'parent':
      return list('Parent epic', [{ value: '', label: NO_PARENT_OPTION }, ...(s.data?.epics ?? []).map((e) => ({ value: e.id, label: `${e.id} ${e.title}` }))], form.parent);
    case 'milestone': {
      const open = (s.data?.milestones ?? []).filter((m) => m.status !== 'closed');
      return list('Milestone', [{ value: '', label: 'No milestone' }, ...open.map((m) => ({ value: m.id, label: m.due ? `${m.title} (${dueText(m)!.text})` : m.title }))], form.milestone);
    }
    case 'repos':
      return { title: 'Repos: the first one ticked is the primary', items: filterRepos(s.data?.repos ?? [], '').map((r) => ({ value: r, label: r })), index: 0 };
    default:
      return undefined;
  }
}

function formKey(s: State, o: Form, k: Key): Step {
  const show = (over: Overlay | undefined): Step => only({ ...s, over });
  const field = FORM_FIELDS[o.field]!;
  const set = (form: Partial<NewBeadForm>, more: Partial<Form> = {}): Step =>
    show({ ...o, ...more, form: { ...o.form, ...form }, errors: { ...o.errors, [field]: undefined }, error: undefined });
  if (o.pick) {
    if (k.name === 'esc' || (field === 'repos' && k.name === 'tab')) return show({ ...o, pick: undefined });
    if (k.name !== 'enter') return show({ ...o, pick: pickKey(o.pick, k) });
    const item = picked(o.pick)[o.pick.index];
    if (!item) return only(s);
    // Any number of repos: the list stays open.
    if (field === 'repos') return set({ repos: toggleRepo(o.form.repos, item.value) });
    return set({ [field]: field === 'priority' ? Number(item.value) : item.value }, { pick: undefined });
  }
  const to = (by: number): Step => show({ ...o, field: clamp(o.field + by, FORM_FIELDS.length - 1) });
  const submit = (): Step => {
    const v = validateNewBead(o.form);
    if ('ok' in v) return run({ ...s, over: { ...o, errors: {}, error: undefined } }, { do: 'create', bead: v.ok });
    const first = FORM_FIELDS.findIndex((f) => f !== 'create' && v.errors[f as keyof NewBeadErrors]);
    return show({ ...o, errors: v.errors, error: undefined, field: first < 0 ? o.field : first });
  };
  if (k.name === 'esc') return show(touched(o) ? { kind: 'discard', over: o, quit: false } : undefined);
  if (k.name === 'ctrl-s') return submit();
  if (k.name === 'tab') return to(1);
  if (k.name === 'shift-tab') return to(-1);
  if (isText(field)) {
    const multi = field !== 'title';
    const edit = editKey(o.edits[field], k, { multi, cols: textCols(s) });
    if (edit) {
      // Up on the first line and Down on the last leave the field.
      if (edit.text === o.edits[field].text && edit.pos === o.edits[field].pos && (k.name === 'up' || k.name === 'down')) return to(k.name === 'up' ? -1 : 1);
      return set({ [field]: edit.text }, { edits: { ...o.edits, [field]: edit } });
    }
    return k.name === 'up' ? to(-1) : k.name === 'down' || k.name === 'enter' ? to(1) : only(s);
  }
  if (k.name === 'up' || k.name === 'down') return to(k.name === 'up' ? -1 : 1);
  if (field === 'create') return k.name === 'enter' ? submit() : only(s);
  const pick = choices(s, o.form, field);
  if (!pick) return only(s);
  if (k.name === 'enter' || k.name === ' ' || k.name === 'right') return show({ ...o, pick: { ...pick, query: '' } });
  // Typing on a list searches it.
  return isChar(k) ? show({ ...o, pick: { ...pick, query: k.name, index: 0 } }) : only(s);
}

/* ---------- selection and scroll ---------- */

/**
 * Keep the selection and the scroll position true after any change. The selected row is found by its key, so a
 * refresh that moves it moves the page with it, and the row stays where the eye left it. A row that is gone gives the
 * selection to the one that took its place.
 */
function settle(was: State, s: State): State {
  const page = Math.max(1, bodyRows(s));
  if (s.bead) {
    const top = clamp(s.bead.top, Math.max(0, detailLines(s).length - page));
    return top === s.bead.top ? s : { ...s, bead: { ...s.bead, top } };
  }
  if (!s.data) return s;
  const list = s.lists[s.view];
  const rows = rowsOf(s);
  const keyed = rows.filter((r) => r.key !== undefined);
  let row = keyed.find((r) => r.key === list.key);
  let top = list.top;
  const old = was.data && was.view === s.view ? rowsOf(was) : [];
  const line = (all: typeof rows, r: (typeof rows)[number]) => all.slice(0, all.indexOf(r)).reduce((n, x) => n + x.lines.length, 0);
  if (!row) {
    const index = old.filter((r) => r.key !== undefined).findIndex((r) => r.key === list.key);
    row = keyed[clamp(index, keyed.length - 1)];
  } else if (was.data !== s.data) {
    const before = old.find((r) => r.key === list.key);
    if (before) top += line(rows, row) - line(old, before);
  }
  if (row) {
    const at = line(rows, row);
    top = Math.min(top, at);
    if (at + row.lines.length > top + page) top = at + row.lines.length - page;
  }
  const total = rows.reduce((n, r) => n + r.lines.length, 0);
  top = clamp(top, Math.max(0, total - page));
  return row?.key === list.key && top === list.top ? s : { ...s, lists: { ...s.lists, [s.view]: { key: row?.key, top } } };
}
