// The TUI's state and what each event does to it. Pure: `update` gives the next state and the effects to run.
import type { BeadCard, BeadDetail, Board, Epic, Milestone } from '../cockpit/model.ts';
import type { ContainerAction, ContainerKind } from '../core/container-rules.ts';
import { REVIEW_TIERS, tierLines, tierName, type ReviewTier, type ReviewView, type RunTier } from '../core/review.ts';
import { EPIC_COLOURS, colourName } from '../core/epic-colour.ts';
import type { TerminalInfo } from '../host/terminal-api.ts';
import { DEFAULT_VIEW, type ViewState } from '../../ui/src/lib/filter.ts';
import { FIELD_LABEL, approveState, draftChanges, draftProblems, editDraft, rebase, requestChangesProblem, staleLines, type EditChanges, type EditDraft } from '../../ui/src/lib/detail.ts';
import { CONTAINER_FIELDS, addCandidates, isContainer, keepTicks, parentOptions, placeOf } from '../../ui/src/lib/containers.ts';
import { dueText } from '../../ui/src/lib/milestones.ts';
import { sessionButtons } from '../../ui/src/lib/terminal.ts';
import { ALL_TYPES, NO_PARENT_OPTION, PRIORITIES, emptyForm, filterRepos, formTouched, toggleRepo, validateNewBead, type NewBeadErrors, type NewBeadForm, type ValidBead } from '../../ui/src/lib/views.ts';
import { editKey, editOf, type Edit } from './edit.ts';
import { isChar, type Key } from './keys.ts';
import { cleanLine } from './text.ts';
import { bodyRows, confirmLines, detailLines, helpLines, pageRows, rowsOf, textCols } from './views.ts';

export const VIEWS = ['board', 'epics', 'milestones'] as const;
export type View = (typeof VIEWS)[number];
export const TABS = ['story', 'criteria', 'spec', 'activity', 'review'] as const;
export type Tab = (typeof TABS)[number];

/** One refresh of everything the views show, all from one `bd list`. */
export type Data = { board: Board; epics: Epic[]; milestones: Milestone[]; queue: string[]; repos: string[]; at: number };

/** A bead's detail with the terminals of the desktop app's session host. */
export type Opened = { detail: BeadDetail; terminals: TerminalInfo[]; hostProblem?: string; /** Absent for an epic and a milestone. */ review?: ReviewView };

export type StartMode = { mode: 'work' | 'specify'; sessionId?: undefined } | { mode: 'resume'; sessionId: string };

export type Effect =
  | { do: 'refresh' }
  | { do: 'open'; id: string }
  | { do: 'approve'; id: string; version: string }
  | { do: 'changes'; id: string; note: string }
  | { do: 'create'; bead: ValidBead }
  /** `sure`: the engineer has said yes to a second session beside a live one. */
  | { do: 'start'; id: string; start: StartMode; sure?: boolean }
  /** Read an epic or a milestone and open its Edit form. */
  | { do: 'edit-form'; id: string }
  | { do: 'edit'; id: string; version: string; changes: EditChanges }
  /** Close or delete an epic or a milestone. `token` is the one of the question the engineer said yes to. */
  | { do: 'end'; action: ContainerAction; id: string; token?: string }
  | { do: 'reopen'; id: string }
  /** Put beads in an epic or a milestone, or take one out (`into` null). `from` is where the screen had each. */
  | { do: 'place'; kind: ContainerKind; ids: string[]; into: string | null; from: Record<string, string | null> }
  /** The review by agents: choose a tier, start one with the tier that was on screen, or stop it (ADR 0058). */
  | { do: 'review'; id: string; act: { set: ReviewTier } | { start: RunTier } | 'stop' }
  | { do: 'redraw' }
  | { do: 'suspend' }
  | { do: 'quit' };

export type PickItem = { value: string; label: string };
export type FormField = keyof NewBeadForm | 'create';
/** What a form makes or edits. */
export type FormOf = 'bead' | ContainerKind;
export const FORM_FIELDS: readonly FormField[] = ['title', 'description', 'acceptance', 'type', 'priority', 'parent', 'milestone', 'repos', 'create'];
export type TextField = 'title' | 'description' | 'acceptance' | 'due';
export const isText = (f: FormField): f is TextField => f === 'title' || f === 'description' || f === 'acceptance' || f === 'due';

/** The fields of a form, in order. An epic's criteria are left for its Edit form, as in the desktop app. */
export function formFields(o: { of: FormOf; base?: BeadDetail; form: Pick<NewBeadForm, 'type'> }): readonly FormField[] {
  if (o.of === 'bead') return o.form.type === 'epic' ? [...FORM_FIELDS.slice(0, -1), 'colour', 'create'] : FORM_FIELDS;
  const fields = CONTAINER_FIELDS[o.of];
  return [...(o.base && o.of === 'epic' ? [...fields.slice(0, 2), 'acceptance' as const, ...fields.slice(2)] : fields), 'create'];
}

export type Picker = { title: string; items: PickItem[]; query: string; index: number };
export type Overlay =
  | { kind: 'help'; top: number }
  | { kind: 'confirm'; title: string; lines: string[]; yes: string; effect: Effect; shown?: boolean; /** The first line shown, when they do not all fit. */ top?: number }
  | { kind: 'resume'; id: string; pick: Picker }
  | { kind: 'tier'; id: string; pick: Picker }
  | { kind: 'note'; id: string; edit: Edit; error?: string }
  /** Tick beads to put in an epic or a milestone, on the list as it was when this opened. */
  | { kind: 'add'; to: Target; cards: BeadCard[]; closed: boolean; query: string; index: number; ticked: string[]; error?: string }
  /** `base`: an edit, with the bead as it was read; else a new one. */
  | { kind: 'form'; of: FormOf; base?: BeadDetail; form: NewBeadForm; field: number; edits: Record<TextField, Edit>; errors: NewBeadErrors; error?: string; pick?: Picker }
  | { kind: 'filter'; edit: Edit }
  /** Text would be lost: ask first. `quit` when it was Ctrl+C. */
  | { kind: 'discard'; over: Overlay; quit: boolean; shown?: boolean };

/** The epic or milestone a command is about. */
export type Target = { kind: ContainerKind; id: string; title: string; status: string };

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
  /** The bead just made, until its row is there to select. */
  made?: string;
  /** The epic just closed: on screen until the cursor moves off it, so `O` and the message are about the same one. */
  keep?: string;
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
  | { type: 'done'; text: string; warn?: boolean; created?: string; /** A bead that no longer exists. */ gone?: string; /** An epic or a milestone just closed. */ closed?: string }
  /** An epic or a milestone to edit, as it is now. With `stale` the form on screen is older: carry it over. */
  | { type: 'edit-form'; detail: BeadDetail; stale?: boolean }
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
  return { cols, rows, view: 'board', lists: { board: at(), epics: at(), milestones: at() }, folded: [], filter: DEFAULT_VIEW, loading: true };
}

/* ---------- keys ---------- */

type Command =
  | 'view-1' | 'view-2' | 'view-3' | 'next' | 'previous' | 'up' | 'down' | 'page-up' | 'page-down' | 'first' | 'last'
  | 'open' | 'fold' | 'fold-all' | 'closed' | 'filter' | 'back' | 'start' | 'resume' | 'approve' | 'changes' | 'review' | 'new' | 'new-container' | 'edit' | 'close' | 'reopen' | 'delete' | 'add' | 'take-out' | 'refresh' | 'help' | 'suspend' | 'quit';
type Where = 'all' | 'list' | 'bead';
export type Binding = { command: Command; keys: string[]; show: string; help: string; where: Where };

/** Every command with its keys: the one place both the key handling and the ? page read. */
export const BINDINGS: readonly Binding[] = [
  { command: 'view-1', keys: ['1'], show: '1', help: 'Board', where: 'all' },
  { command: 'view-2', keys: ['2'], show: '2', help: 'Epics', where: 'all' },
  { command: 'view-3', keys: ['3'], show: '3', help: 'Milestones', where: 'all' },
  { command: 'next', keys: ['tab', 'right', 'l'], show: 'Tab Right l', help: 'Next view, or next tab of a bead', where: 'all' },
  { command: 'previous', keys: ['shift-tab', 'left', 'h'], show: 'Shift+Tab Left h', help: 'Previous view or tab', where: 'all' },
  { command: 'up', keys: ['up', 'k'], show: 'Up k', help: 'Up', where: 'all' },
  { command: 'down', keys: ['down', 'j'], show: 'Down j', help: 'Down', where: 'all' },
  { command: 'page-up', keys: ['pgup', 'ctrl-b', 'ctrl-u'], show: 'PgUp Ctrl+B', help: 'A page up', where: 'all' },
  { command: 'page-down', keys: ['pgdn', 'ctrl-f', 'ctrl-d'], show: 'PgDn Ctrl+F', help: 'A page down', where: 'all' },
  { command: 'first', keys: ['home', 'g'], show: 'Home g', help: 'To the start', where: 'all' },
  { command: 'last', keys: ['end', 'G'], show: 'End G', help: 'To the end', where: 'all' },
  { command: 'new', keys: ['n'], show: 'n', help: 'New bead', where: 'all' },
  { command: 'new-container', keys: ['N'], show: 'N', help: 'New epic (in Epics) or milestone (in Milestones)', where: 'all' },
  { command: 'edit', keys: ['e'], show: 'e', help: 'Edit the epic or milestone', where: 'all' },
  { command: 'add', keys: ['A'], show: 'A', help: 'Add beads to the epic or milestone', where: 'all' },
  { command: 'close', keys: ['C'], show: 'C', help: 'Close the epic or milestone', where: 'all' },
  { command: 'reopen', keys: ['O'], show: 'O', help: 'Reopen the epic or milestone', where: 'all' },
  { command: 'delete', keys: ['D'], show: 'D', help: 'Delete the epic or milestone (asks first)', where: 'all' },
  { command: 'refresh', keys: ['R', 'ctrl-l'], show: 'R Ctrl+L', help: 'Refresh now (it refreshes every 15 s)', where: 'all' },
  { command: 'help', keys: ['?'], show: '?', help: 'These keys', where: 'all' },
  { command: 'suspend', keys: ['ctrl-z'], show: 'Ctrl+Z', help: 'Back to the shell for now (not on Windows)', where: 'all' },
  { command: 'quit', keys: ['q', 'ctrl-c'], show: 'q Ctrl+C', help: 'Quit', where: 'all' },
  { command: 'open', keys: ['enter'], show: 'Enter', help: 'Open the bead', where: 'list' },
  { command: 'fold', keys: [' '], show: 'Space', help: 'Fold or unfold an epic or milestone', where: 'list' },
  { command: 'fold-all', keys: ['z'], show: 'z', help: 'Fold or unfold all', where: 'list' },
  { command: 'closed', keys: ['x'], show: 'x', help: 'Show or hide closed beads (Board, Epics)', where: 'list' },
  { command: 'filter', keys: ['/'], show: '/', help: 'Filter by id or title (Board, Epics)', where: 'list' },
  { command: 'take-out', keys: ['t'], show: 't', help: 'Take the bead out of its epic or milestone', where: 'list' },
  { command: 'back', keys: ['esc', 'backspace'], show: 'Esc', help: 'Back to the list, or clear the filter', where: 'all' },
  { command: 'start', keys: ['s'], show: 's', help: 'Start a Claude session: Specify from Backlog, else work', where: 'bead' },
  { command: 'resume', keys: ['r'], show: 'r', help: 'Resume a session', where: 'bead' },
  { command: 'approve', keys: ['a'], show: 'a', help: 'Approve the spec (asks first)', where: 'bead' },
  { command: 'changes', keys: ['c'], show: 'c', help: 'Request changes to the spec', where: 'bead' },
  { command: 'review', keys: ['v'], show: 'v', help: 'Review by agents: choose a tier and start, or stop it', where: 'bead' },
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

/** Select the epic or milestone just made, once a refresh has it: one that had begun before does not. */
function selectMade(s: State, data: Data): Partial<State> {
  const view = data.epics.some((x) => x.id === s.made) ? 'epics' : data.milestones.some((x) => x.id === s.made) ? 'milestones' : undefined;
  return view && s.made ? { made: undefined, lists: { ...s.lists, [view]: { ...s.lists[view], key: s.made } } } : {};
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
      // A list that was refused as old is read again. Otherwise it stays as it is, so no row moves under a key.
      return only({ ...s, ...selectMade(s, e.data), data: e.data, loading: false, problem: undefined, over: s.over?.kind === 'add' && s.over.error ? reread(s.over, e.data.board.cards) : s.over });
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
      if (e.created) return only({ ...next, bead: { id: e.created, tab: 'story', top: 0 }, made: e.created }, { do: 'open', id: e.created });
      if (e.closed) return only({ ...next, keep: e.closed });
      if (e.gone && s.bead?.id === e.gone) return only({ ...next, bead: undefined });
      return only(next);
    }
    case 'failed': {
      const next: State = { ...s, busy: undefined };
      // The text typed stays, with the reason beside it.
      if (s.over?.kind === 'form' || s.over?.kind === 'note' || s.over?.kind === 'add') return only({ ...next, over: { ...s.over, error: e.text } });
      return only({ ...next, over: undefined, message: { kind: 'bad', text: e.text } });
    }
    case 'edit-form':
      return only({ ...s, busy: undefined, over: e.stale && s.over?.kind === 'form' && s.over.base ? carried(s.over, s.over.base, e.detail) : editForm(e.detail) });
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
  if (c === 'new') return s.busy ? say(s, s.busy) : only({ ...s, over: newForm('bead') });
  if (onContainer(c)) return s.busy ? say(s, s.busy) : containerCommand(s, c);
  return s.bead ? beadCommand(s, s.bead, c) : listCommand(s, c);
}

/* ---------- epics and milestones ---------- */

const ON_CONTAINER = ['new-container', 'edit', 'add', 'close', 'reopen', 'delete', 'take-out'] as const;
type ContainerCommand = (typeof ON_CONTAINER)[number];
const onContainer = (c: Command): c is ContainerCommand => (ON_CONTAINER as readonly Command[]).includes(c);

/** The epic or milestone with this id: as it is open, else from the last refresh, which has no row of one just made. */
function targetOf(s: State, id: string | undefined): Target | undefined {
  const d = s.bead?.id === id ? s.bead?.opened?.detail : undefined;
  if (d && isContainer(d.type)) return { kind: d.type, id: d.id, title: d.title, status: d.status };
  const e = s.data?.epics.find((x) => x.id === id);
  const m = e ? undefined : s.data?.milestones.find((x) => x.id === id);
  const x = e ?? m;
  return x && { kind: e ? 'epic' : 'milestone', id: x.id, title: x.title, status: x.status };
}

function containerCommand(s: State, c: ContainerCommand): Step {
  if (c === 'new-container') {
    if (s.view === 'board') return say(s, 'Press 2 for Epics or 3 for Milestones first, then N.');
    return only({ ...s, over: newForm(s.view === 'epics' ? 'epic' : 'milestone') });
  }
  const row = s.bead ? undefined : rowsOf(s).find((r) => r.key === s.lists[s.view].key);
  // Its own row, or itself when it is open. A bead's row stands for what the bead is in only where that is meant.
  const own = targetOf(s, s.bead?.id ?? row?.bead);
  const around = own ?? targetOf(s, row?.folds);
  if (c === 'take-out') {
    const card = row?.bead !== undefined && row.folds !== undefined && row.bead !== row.folds ? row.bead : undefined;
    const from = card && targetOf(s, row!.folds);
    if (!card || !from) return say(s, 'Select a bead under an epic (2) or a milestone (3) to take it out.');
    return run(s, { do: 'place', kind: from.kind, ids: [card], into: null, from: { [card]: from.id } });
  }
  const t = c === 'add' ? around : own;
  if (!t && s.bead && !s.bead.opened) return say(s, READING);
  if (!t) return say(s, `Select ${s.view === 'board' || s.bead ? 'an epic (2) or a milestone (3)' : s.view === 'epics' ? 'the epic itself' : 'the milestone itself'} to ${c === 'add' ? 'add beads to' : c} it.`);
  // The core functions say no to a close or a reopen that is not one: they read the bead as it is now.
  if (c === 'reopen') return run(s, { do: 'reopen', id: t.id });
  if (t.status === 'closed' && (c === 'edit' || c === 'add')) return say(s, `${t.id} is closed. O reopens it.`);
  if (c === 'edit') return run(s, { do: 'edit-form', id: t.id });
  if (c === 'add') return only({ ...s, over: { kind: 'add', to: t, cards: s.data!.board.cards, closed: false, query: '', index: 0, ticked: [] } });
  return run(s, { do: 'end', action: c === 'close' ? 'close' : 'delete', id: t.id });
}

type Add = Extract<Overlay, { kind: 'add' }>;

const reread = (o: Add, cards: BeadCard[]): Add => ({ ...o, cards, ticked: keepTicks(cards, o.to.kind, o.to.id, o.ticked) });

/** The beads the Add beads page lists, as a picker: those that can go in, and any that are ticked. */
export function addPicker(o: Add): Picker {
  const cards = addCandidates(o.cards, o.to.kind, o.to.id, '', true).flatMap((g) => g.cards);
  const items = cards.filter((c) => o.closed || c.status !== 'closed' || o.ticked.includes(c.id)).map((c) => {
    const at = placeOf(o.to.kind, c);
    return { value: c.id, label: `${c.id} ${c.title}${c.status === 'closed' ? ' (closed)' : ''}${at ? ` (in ${at})` : ''}` };
  });
  return { title: `Add beads to ${o.to.id} ${o.to.title}`, items, query: o.query, index: o.index };
}

function addKey(s: State, o: Add, k: Key): Step {
  const show = (over: Overlay | undefined): Step => only({ ...s, over });
  const p = addPicker(o);
  switch (k.name) {
    case 'esc':
      return show(touched(o) ? { kind: 'discard', over: o, quit: false } : undefined);
    case 'tab':
      return show({ ...o, closed: !o.closed, index: 0 });
    case 'enter': {
      const item = picked(p)[p.index];
      if (!item) return only(s);
      return show({ ...o, error: undefined, ticked: o.ticked.includes(item.value) ? o.ticked.filter((x) => x !== item.value) : [...o.ticked, item.value] });
    }
    case 'ctrl-s': {
      if (o.ticked.length === 0) return show({ ...o, error: 'Tick a bead first, with Enter.' });
      const from = Object.fromEntries(o.cards.filter((c) => o.ticked.includes(c.id)).map((c) => [c.id, placeOf(o.to.kind, c)]));
      return run({ ...s, over: { ...o, error: undefined } }, { do: 'place', kind: o.to.kind, ids: o.ticked, into: o.to.id, from });
    }
    default: {
      const { query, index } = pickKey(p, k);
      return show({ ...o, query, index });
    }
  }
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
    return only({ ...s, made: undefined, keep: next === at.key ? s.keep : undefined, lists: { ...s.lists, [s.view]: { key: next, top: next === keys[0] ? 0 : at.top } } });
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
    case 'review': {
      const { review } = b.opened;
      if (!review) return say(s, 'Only a bead with code of its own has a review.');
      const at: State = { ...s, bead: b.tab === 'review' ? b : toTab(b, 'review') };
      if (review.run?.state === 'running') {
        return only({ ...at, over: { kind: 'confirm', title: `Stop the review of ${d.id}?`, lines: ['Its agents end now, and it has no result.'], yes: 'stop', effect: { do: 'review', id: d.id, act: 'stop' } } });
      }
      const items = REVIEW_TIERS.map((t) => ({ value: t, label: tierName(t) }));
      return only({ ...at, over: { kind: 'tier', id: d.id, pick: { title: `Review tier of ${d.id}`, items, query: '', index: REVIEW_TIERS.indexOf(review.tier) } } });
    }
    default:
      return only(s);
  }
}

/* ---------- overlays ---------- */

const editsOf = (f: Pick<NewBeadForm, TextField>): Record<TextField, Edit> => ({ title: editOf(f.title), description: editOf(f.description), acceptance: editOf(f.acceptance), due: editOf(f.due) });
const formOf = (of: FormOf, form: NewBeadForm, more: Partial<Form> = {}): Form => ({ kind: 'form', of, form, field: 0, edits: editsOf(form), errors: {}, ...more });
const newForm = (of: FormOf): Form => formOf(of, emptyForm(of === 'bead' ? undefined : of));

/** The form's fields as an edit of `base`: those it does not show stay as they are. */
const draftOf = (o: Form, base: BeadDetail): EditDraft => {
  const { title, description, acceptance, priority, parent, milestone, due, colour } = o.form;
  return { ...editDraft(base), title, description, acceptance, priority, parent, milestone, due, colour };
};
const editForm = (d: BeadDetail): Form | undefined => (isContainer(d.type) ? formOf(d.type, editDraft(d), { base: d }) : undefined);

/** The form over a newer reading: fields changed elsewhere are taken, and those changed on both sides are named. */
function carried(o: Form, base: BeadDetail, now: BeadDetail): Form {
  const r = rebase(base, now, draftOf(o, base));
  const lines = [...staleLines(r.taken), ...r.conflicts.map((c) => `The ${FIELD_LABEL[c.field]} was changed on both sides, to: ${c.field === 'colour' ? colourName(String(c.theirs)) : String(c.theirs) || '(empty)'}.`), r.conflicts.length > 0 ? 'Ctrl+S saves yours.' : 'Ctrl+S saves.'];
  const taken = new Set<string>(r.taken);
  const fresh = editsOf(r.draft);
  const edits = Object.fromEntries(Object.entries(o.edits).map(([k, e]) => [k, taken.has(k) ? fresh[k as TextField] : e])) as Record<TextField, Edit>;
  return { ...o, base: now, form: r.draft, edits, errors: {}, error: lines.join(' ') };
}

const formChanged = (o: Form): boolean => (o.base ? Object.keys(draftChanges(o.base, draftOf(o, o.base))).length > 0 : formTouched(o.form, o.of === 'bead' ? undefined : o.of));

/** Text that closing the overlay would lose. */
const touched = (o: Overlay): boolean => (o.kind === 'note' ? o.edit.text.trim() !== '' : o.kind === 'add' ? o.ticked.length > 0 : o.kind === 'form' && formChanged(o));

const BUSY: Partial<Record<Effect['do'], string>> = { approve: 'Approving', changes: 'Sending', create: 'Creating it', start: 'Starting the session', 'edit-form': 'Reading it', edit: 'Saving', reopen: 'Reopening' };
/** Start a write: the state says what runs, so it is not started twice. */
const run = (s: State, effect: Effect): Step => {
  if (effect.do === 'review') return only({ ...s, busy: effect.act === 'stop' ? 'Stopping the review' : 'start' in effect.act ? 'Starting the review' : 'Saving' }, effect);
  const busy = effect.do === 'end' ? (effect.action === 'close' ? 'Closing' : 'Deleting') : effect.do === 'place' ? (effect.into === null ? 'Taking it out' : 'Adding') : BUSY[effect.do];
  return only({ ...s, busy }, effect);
};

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
    case 'confirm': {
      const by = ({ up: -1, k: -1, down: 1, j: 1, pgup: -pageRows(s), pgdn: pageRows(s) } as Record<string, number>)[k.name];
      if (by !== undefined) return show({ ...o, top: clamp((o.top ?? 0) + by, Math.max(0, confirmLines(s, o).length - pageRows(s))) });
      // Enter is no yes: it is too easy to press by habit.
      if (k.name === 'y') return run({ ...s, over: undefined }, o.effect);
      return k.name === 'n' || k.name === 'esc' ? show(undefined) : only(s);
    }
    case 'add':
      return addKey(s, o, k);
    case 'resume': {
      if (k.name === 'esc') return show(undefined);
      if (k.name === 'enter') {
        const item = picked(o.pick)[o.pick.index];
        return item ? run({ ...s, over: undefined }, { do: 'start', id: o.id, start: { mode: 'resume', sessionId: item.value } }) : only(s);
      }
      return show({ ...o, pick: pickKey(o.pick, k) });
    }
    case 'tier': {
      if (k.name === 'esc') return show(undefined);
      if (k.name !== 'enter') return show({ ...o, pick: pickKey(o.pick, k) });
      const tier = picked(o.pick)[o.pick.index]?.value as ReviewTier | undefined;
      if (!tier) return only(s);
      if (tier === 'none') return run({ ...s, over: undefined }, { do: 'review', id: o.id, act: { set: tier } });
      // What it runs and costs is on screen before the yes that starts it.
      return show({ kind: 'confirm', title: `Start a ${tierName(tier)} review of ${o.id}?`, lines: tierLines(tier), yes: 'start', effect: { do: 'review', id: o.id, act: { start: tier } } });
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
  if (k.name === 'paste') return { ...p, query: p.query + cleanLine(k.text ?? '').trim(), index: 0 };
  return isChar(k) ? { ...p, query: p.query + k.name, index: 0 } : p;
}

type Form = Extract<Overlay, { kind: 'form' }>;

/** The choices of a form field, from the last refresh, as the cockpit's New bead dialog lists them. */
function choices(s: State, form: NewBeadForm, field: FormField, base?: BeadDetail): Omit<Picker, 'query'> | undefined {
  const list = (title: string, items: PickItem[], value: string) => ({ title, items, index: Math.max(0, items.findIndex((i) => i.value === value)) });
  switch (field) {
    case 'type':
      return list('Type', ALL_TYPES.map((t) => ({ value: t, label: t })), form.type);
    case 'priority':
      return list('Priority', PRIORITIES.map(([n, label]) => ({ value: String(n), label })), String(form.priority));
    case 'parent':
      return list('Parent epic', [{ value: '', label: NO_PARENT_OPTION }, ...parentOptions(s.data?.epics ?? [], { id: base?.id, type: form.type }, base?.parent).map((e) => ({ value: e.id, label: `${e.id} ${e.title}` }))], form.parent);
    case 'milestone': {
      const open = (s.data?.milestones ?? []).filter((m) => m.status !== 'closed' || m.id === base?.milestone);
      return list('Milestone', [{ value: '', label: 'No milestone' }, ...open.map((m) => ({ value: m.id, label: m.due ? `${m.title} (${dueText(m)!.text})` : m.title }))], form.milestone);
    }
    case 'colour':
      return list('Colour', ['', ...EPIC_COLOURS].map((c) => ({ value: c, label: colourName(c) })), form.colour);
    case 'repos':
      return { title: 'Repos: the first one ticked is the primary', items: filterRepos(s.data?.repos ?? [], '').map((r) => ({ value: r, label: r })), index: 0 };
    default:
      return undefined;
  }
}

function formKey(s: State, o: Form, k: Key): Step {
  const show = (over: Overlay | undefined): Step => only({ ...s, over });
  const fields = formFields(o);
  const field = fields[o.field]!;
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
  const to = (by: number): Step => show({ ...o, field: clamp(o.field + by, fields.length - 1) });
  const submit = (): Step => {
    const at = (errors: NewBeadErrors): Step => {
      const first = fields.findIndex((f) => f !== 'create' && errors[f as keyof NewBeadErrors]);
      // A problem of a field this form does not have is said above it.
      return show({ ...o, errors, error: first < 0 ? Object.values(errors).find(Boolean) : undefined, field: first < 0 ? o.field : first });
    };
    if (o.base) {
      const draft = draftOf(o, o.base);
      const problems = draftProblems(o.base, draft);
      if (Object.keys(problems).length > 0) return at(problems);
      const changes = draftChanges(o.base, draft);
      if (Object.keys(changes).length === 0) return show(undefined);
      return run({ ...s, over: { ...o, errors: {}, error: undefined } }, { do: 'edit', id: o.base.id, version: o.base.version, changes });
    }
    const v = validateNewBead(o.form);
    if ('ok' in v) return run({ ...s, over: { ...o, errors: {}, error: undefined } }, { do: 'create', bead: v.ok });
    return at(v.errors);
  };
  if (k.name === 'esc') return show(touched(o) ? { kind: 'discard', over: o, quit: false } : undefined);
  if (k.name === 'ctrl-s') return submit();
  if (k.name === 'tab') return to(1);
  if (k.name === 'shift-tab') return to(-1);
  if (isText(field)) {
    const multi = field !== 'title' && field !== 'due';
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
  const pick = choices(s, o.form, field, o.base);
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
