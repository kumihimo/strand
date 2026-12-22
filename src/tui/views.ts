// What the TUI shows: the state as lines. Pure. How beads are grouped, ordered and worded comes from the cockpit's own
// modules (ui/src/lib), so the two never disagree.
import type { BeadCard, Epic, Milestone } from '../cockpit/model.ts';
import { COLUMNS, approveState, criteriaRows, hasProseLines, newestFirst, prRef, relationGroups } from '../../ui/src/lib/detail.ts';
import { STAGE_ORDER, applyEpics, boardColumns } from '../../ui/src/lib/filter.ts';
import { sessionLight, stageLabel, statusPill, wipState } from '../../ui/src/lib/format.ts';
import { dueText } from '../../ui/src/lib/milestones.ts';
import { epicEmptyText, epicProgress, milestoneProgress, percentText } from '../../ui/src/lib/progress.ts';
import { liveElsewhere } from '../../ui/src/lib/terminal.ts';
import { ACCEPTANCE_PLACEHOLDER, DESCRIPTION_PLACEHOLDER, NEEDS_PRIMARY, NO_PARENT_OPTION, NO_REPO_NOTE, PRIORITIES, epicSegments, lacksPrimary, reviewRows, waitingOnYou, wipBanners, wipBars } from '../../ui/src/lib/views.ts';
import { cursorOf, editLines, type Edit } from './edit.ts';
import { BINDINGS, FORM_FIELDS, MIN_COLS, MIN_ROWS, TABS, VIEWS, picked, tooSmall, type FormField, type Overlay, type Picker, type State, type Tab, type View } from './state.ts';
import { cleanLine, lineText, marked, pad, truncate, width, wrap, type Line, type Span, type Style } from './text.ts';

/** `cursor` is set while text is typed: the only time the cursor shows. */
export type Frame = { lines: Line[]; cursor?: { row: number; col: number } };

/** One entry of a list: what it opens and folds, and its lines. Only one with a key can be selected. */
export type Row = { key?: string; bead?: string; folds?: string; lines: Line[] };

const VIEW_LABEL: Record<View, string> = { brief: 'Brief', board: 'Board', epics: 'Epics', milestones: 'Milestones', review: 'Review' };
const TAB_LABEL: Record<Tab, string> = { story: 'Story', criteria: 'Criteria', spec: 'Spec', activity: 'Activity' };

/** The lines around the page: the views, the status, the message and the keys. */
const FRAME_ROWS = 4;
/** A bead's own heading: its title, its facts, its tabs. */
const BEAD_ROWS = 3;

/** Lines of a whole page, such as help or a form. */
export const pageRows = (s: State): number => Math.max(1, s.rows - FRAME_ROWS - (messageLines(s).length - 1));
/** Lines the list or the bead's text has. */
export const bodyRows = (s: State): number => Math.max(1, pageRows(s) - (s.bead ? BEAD_ROWS : 0));
/** Width of the text fields. */
export const textCols = (s: State): number => Math.max(10, s.cols - 2);

/** The message above the keys, on as many lines as it takes, up to half the screen. */
function messageLines(s: State): Line[] {
  if (s.over?.kind === 'filter') return [[]];
  const [text, style]: [string, Style] = s.busy ? [`${s.busy}...`, 'accent'] : s.message ? [s.message.text, s.message.kind] : s.bead?.news && !s.over ? [s.bead.news, 'warn'] : [s.problem ?? '', 'bad'];
  if (!text) return [[]];
  const lines = wrap(cleanLine(text), s.cols);
  const max = Math.floor(s.rows / 2);
  const shown = lines.slice(0, max);
  if (lines.length > max) shown[max - 1] = truncate(`${shown[max - 1]} ${lines[max]}`, s.cols);
  return shown.map((l) => [[l, style]]);
}

const dim = (t: string): Span => [t, 'dim'];
const day = (iso: string): string => iso.replace('T', ' ').slice(0, 16);
const clock = (ms: number): string => new Date(ms).toLocaleTimeString('en-GB');
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** Text on the left and right of one line; the left is cut when both do not fit. */
function sides(left: Line, right: Line, cols: number): Line {
  const r = width(cleanLine(lineText(right)));
  if (r === 0) return left;
  const room = Math.max(0, cols - r - 1);
  const out: Span[] = [];
  let used = 0;
  for (const span of left) {
    const [t, style] = typeof span === 'string' ? [span, undefined] : span;
    const text = cleanLine(t);
    const w = width(text);
    const part = used + w > room ? pad(text, Math.max(0, room - used)) : text;
    used += width(part);
    out.push(style ? [part, style] : part);
    if (used >= room) break;
  }
  return [...out, ' '.repeat(Math.max(1, cols - used - r)), ...right];
}

/* ---------- lists ---------- */

const heading = (text: string, count?: string | number, note?: string): Row => ({
  lines: [[], [[text, 'head'], ...(count === undefined ? [] : [` ${count}`]), ...(note ? [dim(`  ${note}`)] : [])]],
});
const note = (text: string): Row => ({ lines: [[dim(`  ${text}`)]] });

const PILL: Partial<Record<string, Style>> = { 'awaiting approval': 'warn', ready: 'good', blocked: 'bad' };

type Item = { key: string; id: string; title: string; priority?: number; card?: BeadCard; right?: Line; under?: string; folds?: string; indent?: number };

/** One bead on one line: the session light, its id, priority and title, and its state on the right. */
function item(s: State, idCols: number, i: Item): Row {
  const c = i.card;
  const light = c && sessionLight(c);
  const mark: Span = light ? (light.state === 'waiting' ? ['!', 'warn'] : ['●', 'good']) : ' ';
  const pill = c && statusPill(c);
  const right: Line = i.right ?? (pill ? [[pill, PILL[pill] ?? 'dim']] : []);
  const left: Line = [' '.repeat(1 + (i.indent ?? 0)), mark, ' ', [pad(cleanLine(i.id), idCols), 'accent'], i.priority === undefined ? '' : ` P${i.priority}`, ' ', i.title];
  const lines: Line[] = [sides(left, right, s.cols)];
  if (i.under) lines.push([' '.repeat(4 + (i.indent ?? 0)), dim(i.under)]);
  return { key: i.key, bead: i.id, folds: i.folds, lines };
}

const idCols = (ids: readonly string[]): number => Math.min(20, Math.max(0, ...ids.map((id) => width(cleanLine(id)))));

/** The rows of the view on screen. The filter and the closed toggle are the cockpit's own (ui/src/lib/filter.ts). */
export function rowsOf(s: State): Row[] {
  if (!s.data) return [];
  const rows = { brief: briefRows, board: boardRows, epics: epicRows, milestones: milestoneRows, review: reviewQueue }[s.view](s, s.data);
  // The first heading needs no space above it.
  const first = rows[0];
  return first && first.lines[0]?.length === 0 ? [{ ...first, lines: first.lines.slice(1) }, ...rows.slice(1)] : rows;
}

type D = NonNullable<State['data']>;

function briefRows(s: State, d: D): Row[] {
  const { brief, board } = d;
  const cards = new Map(board.cards.map((c) => [c.id, c]));
  const w = waitingOnYou(brief, board.cards);
  const cols = idCols([...brief.waiting, ...brief.ready, ...brief.blocked].map((b) => b.id).concat(brief.sessions.map((x) => x.beadId)));
  const row = (at: string, b: { id: string; title: string }, more: Partial<Item> = {}): Row => item(s, cols, { key: `${at}:${b.id}`, id: b.id, title: b.title, priority: cards.get(b.id)?.priority, card: cards.get(b.id), ...more });
  const out: Row[] = wipBanners(brief.wip, board.wip.mode).map((b) => ({ lines: [[[`${b}.`, 'warn']]] }));
  out.push(heading('Waiting on you', w.total));
  if (w.total === 0) out.push(note('Nothing waits on you.'));
  out.push(...w.approve.map((b) => row('approve', b, { right: [['approve spec', 'warn']] })), ...w.review.map((b) => row('review', b, { right: [['review', 'warn']] })));
  out.push(heading('Ready', brief.ready.length), ...(brief.ready.length ? brief.ready.map((b) => row('ready', b)) : [note('Nothing ready.')]));
  out.push(heading('Blocked', brief.blocked.length));
  if (brief.blocked.length === 0) out.push(note('Nothing blocked.'));
  out.push(...brief.blocked.map((b) => row('blocked', b, { right: [dim(b.blockers.length ? `by ${b.blockers.join(', ')}` : 'marked blocked')] })));
  out.push(heading('Work in progress'));
  for (const b of wipBars(brief.wip)) {
    const full = Math.round(b.pct / 5);
    out.push({ lines: [[`  ${pad(b.label, 7)} `, ['█'.repeat(full), b.full ? 'warn' : 'good'], dim('░'.repeat(20 - full)), ` ${b.count}/${b.limit}`, ...(b.full ? [[' at the limit', 'warn'] as Span] : [])]] });
  }
  out.push(heading('Live sessions', brief.sessions.length));
  if (brief.sessions.length === 0) out.push(note('No live Claude Code sessions.'));
  out.push(...brief.sessions.map((x) => row(`session-${x.sessionId}`, { id: x.beadId, title: cards.get(x.beadId)?.title ?? '' }, { right: [dim(`since ${day(x.startedAt)}`)] })));
  return out;
}

function boardRows(s: State, d: D): Row[] {
  const { board, queue } = d;
  const out: Row[] = [];
  const columns = boardColumns(board.cards, s.filter, queue);
  const cols = idCols(columns.flatMap((c) => c.shown.map((b) => b.id)));
  for (const { key, label, sub, wip } of COLUMNS) {
    const { shown, total } = columns.find((c) => c.stage === key)!;
    // An empty Queued says nothing: beads are queued in the desktop app.
    if (key === 'queued' && total === 0) continue;
    const hidden = total - shown.length;
    const limit = wip && board.wip.limits[wip];
    const full = wip && wipState(board.wip[wip], limit!) === 'full';
    const count = wip ? `${board.wip[wip]}/${limit}${full ? ' at the limit' : ''}` : hidden ? `${shown.length} of ${total}` : total;
    out.push(heading(label, count, key === 'queued' ? 'starts by itself while the desktop app runs' : sub.replace('◆ ', '').replaceAll(' → ', ', ')));
    if (shown.length === 0) out.push(note(total === 0 ? 'Empty' : key === 'done' && s.filter.hideClosed && !s.filter.text ? 'Closed beads are hidden. x shows them.' : 'No matches'));
    out.push(...shown.map((c) => item(s, cols, { key: c.id, id: c.id, title: c.title, priority: c.priority, card: c })));
  }
  return out;
}

/** The beads under an epic or a milestone, each with its stage and state. */
function children(s: State, parent: string, cards: BeadCard[], cols: number): Row[] {
  return cards.map((c) => {
    const pill = statusPill(c);
    // "Done closed" says it twice.
    const right: Line = c.stage === 'done' ? [dim('done')] : [dim(`${stageLabel(c.stage)} · `), [pill, PILL[pill] ?? 'dim']];
    return item(s, cols, { key: `${parent}/${c.id}`, id: c.id, title: c.title, priority: c.priority, card: c, right, folds: parent, indent: 2 });
  });
}

const foldMark = (s: State, key: string): Span => dim(s.folded.includes(key) ? '+ ' : '- ');

function epicRows(s: State, d: D): Row[] {
  const shown = applyEpics(d.epics, s.filter);
  if (d.epics.length === 0) return [note('No open epics. Press n and pick the type epic.')];
  if (shown.length === 0) return [note('No epic has a bead that matches the filter.')];
  const cols = idCols(shown.flatMap((e) => e.children.map((c) => c.id)));
  return shown.flatMap((e: Epic) => {
    const n = Object.fromEntries(epicSegments(e).map((x) => [x.key, x.n]));
    const percent = percentText(epicProgress(e), epicEmptyText(e));
    const counts = e.total === 0 ? percent : `${percent} · ${n.closed ?? 0}/${e.total} closed · ${n.inProgress ?? 0} in progress · ${n.ready ?? 0} ready · ${n.blocked ?? 0} blocked${n.other ? ` · ${n.other} other` : ''}`;
    const head: Row = { key: e.id, bead: e.id, folds: e.id, lines: [[' ', foldMark(s, e.id), [e.id, 'accent'], ` P${e.priority} `, [e.title, 'bold']], ['   ', dim(counts)]] };
    if (e.total === 0 || s.folded.includes(e.id)) return [head];
    return [head, ...(e.children.length ? children(s, e.id, e.children, cols) : [note('  All children are closed. x shows them.')])];
  });
}

function milestoneRows(s: State, d: D): Row[] {
  if (d.milestones.length === 0) return [note('No milestones yet. The desktop app makes them.')];
  const cols = idCols(d.milestones.flatMap((m) => m.children.map((c) => c.id)));
  return d.milestones.flatMap((m: Milestone) => {
    const due = dueText(m);
    const percent = percentText(milestoneProgress(m));
    const counts = m.total === 0 ? percent : [percent, `${m.done}/${m.total} done`, ...STAGE_ORDER.filter((x) => x !== 'done' && m.counts[x] > 0).map((x) => `${stageLabel(x)} ${m.counts[x]}`)].join(' · ');
    const status: Line = m.status === 'closed' ? [dim('  closed')] : due ? [[`  ${due.text}`, due.overdue ? 'bad' : 'dim']] : [dim('  no due date')];
    const head: Row = { key: m.id, bead: m.id, folds: m.id, lines: [[' ', foldMark(s, m.id), [m.id, 'accent'], ' ', [m.title, 'bold'], ...status], ['   ', dim(counts)]] };
    return s.folded.includes(m.id) ? [head] : [head, ...children(s, m.id, m.children, cols)];
  });
}

function reviewQueue(s: State, d: D): Row[] {
  const rows = reviewRows(d.review);
  if (rows.length === 0) return [note('Nothing waiting for review.')];
  const cols = idCols(rows.map((c) => c.id));
  return [
    heading('Review queue', rows.length, 'Merge on the forge; the bead closes when the merge lands.'),
    ...rows.map((c) => {
      const pr = c.pr && prRef(c.pr);
      const under = [c.type, c.repo, c.branch].filter(Boolean).join(' · ');
      const row = item(s, cols, { key: c.id, id: c.id, title: c.title, priority: c.priority, card: c, under, right: [dim(c.ciUnknown ? 'CI unknown' : '')] });
      return { ...row, lines: [...row.lines, ['    ', dim(pr ? (pr.url ?? pr.text) : 'no PR')] as Line] };
    }),
  ];
}

/* ---------- a bead ---------- */

const para = (text: string, cols: number, indent = 0): Line[] => wrap(text, Math.max(10, cols - indent)).map((l) => [' '.repeat(indent) + l]);
const told = (text: string, cols: number, style: Style): Line[] => wrap(text, cols).map((l) => [[l, style]]);

/** The bead's open tab, as lines of the terminal's width. */
export function detailLines(s: State): Line[] {
  const b = s.bead;
  if (!b) return [];
  if (!b.opened) return b.problem ? told(b.problem, s.cols, 'bad') : [[dim('Loading...')]];
  const { detail: d, terminals, hostProblem } = b.opened;
  const out: Line[] = b.problem ? [...told(b.problem, s.cols, 'bad'), []] : [];
  switch (b.tab) {
    case 'story': {
      out.push(...(d.description?.trim() ? para(d.description, s.cols) : [[dim('No description written yet.')]]));
      const titles = new Map((s.data?.board.cards ?? []).map((c) => [c.id, c.title]));
      for (const e of s.data?.epics ?? []) titles.set(e.id, e.title);
      for (const g of relationGroups(d.relations)) {
        out.push([], [[g.label, 'head']]);
        for (const id of g.ids) out.push(['  ', [id, 'accent'], ` ${titles.get(id) ?? ''}`]);
        if (g.hidden) out.push([dim(`  and ${g.hidden} more`)]);
      }
      return out;
    }
    case 'criteria': {
      if (d.planApprovedAt) out.push([dim(`Plan approved ${day(d.planApprovedAt)}`)], []);
      if (d.criteriaChanged) out.push(...told('The criteria no longer match the approved baseline. Claude should show you the change and ask before going on.', s.cols, 'warn'), []);
      const rows = criteriaRows(d.criteria);
      // Before approval the criteria may be free text: show it as typed.
      if (!d.planApprovedAt && hasProseLines(d.acceptance)) out.push(...para(d.acceptance ?? '', s.cols));
      else if (rows.length === 0) out.push([dim('No acceptance criteria written yet.')]);
      else {
        for (const r of rows) {
          const [box, style] = ({ verified: ['[x]', 'good'], unverified: ['[!]', 'warn'], open: ['[ ]', 'dim'] } as const)[r.state];
          const text = wrap(r.text, s.cols - 4);
          out.push([[box, style], ` ${text[0] ?? ''}`], ...text.slice(1).map((l): Line => [`    ${l}`]));
          if (r.state === 'unverified') out.push([['    ticked, no evidence', 'warn']]);
          if (r.check !== undefined) out.push(...wrap(`check: ${r.check}`, s.cols - 4).map((l): Line => [dim(`    ${l}`)]));
          if (r.evidence !== undefined) out.push(...wrap(`verified: ${r.evidence}`, s.cols - 4).map((l): Line => [dim(`    ${l}`)]));
        }
      }
      const a = approveState(d);
      if (a.show) {
        out.push([]);
        if (a.disabled) out.push([['Approval needs:', 'warn']], ...a.reasons.flatMap((r) => para(r, s.cols, 2)));
        else out.push([['Waits for you: a approves the spec, c requests changes.', 'warn']]);
        if (d.wipWarning) out.push(...told(d.wipWarning, s.cols, 'warn'));
      }
      return out;
    }
    case 'spec':
      out.push([dim(`Format: ${d.specFormat}`)], []);
      out.push(...(d.design?.trim() ? para(d.design, s.cols) : [[dim('No spec written yet.')] as Line]));
      return out;
    case 'activity': {
      out.push([['Sessions', 'head']]);
      if (hostProblem) out.push(...told(hostProblem, s.cols, 'warn'));
      if (terminals.some((t) => t.beadId === d.id && !t.exited)) out.push([['A session runs in the desktop app.', 'good']]);
      else if (liveElsewhere(d, terminals, d.id)) out.push(...told('The tracker lists a live session for this bead that is not in the desktop app.', s.cols, 'warn'));
      if (d.sessions.length === 0) out.push([dim('No sessions recorded.')]);
      for (const x of [...d.sessions].reverse()) out.push([`${day(x.startedAt)} `, dim(x.sessionId), ' ', x.endedAt ? dim(x.archived ? 'archived' : 'ended') : ['live', 'good']]);
      out.push([], [['Comments', 'head']]);
      if (d.comments.length === 0) out.push([dim('No comments yet.')]);
      for (const c of newestFirst(d.comments)) out.push([dim(`${day(c.created_at)} ${c.author}`)], ...para(c.text, s.cols, 2));
      return out;
    }
  }
}

function beadHead(s: State): Line[] {
  const b = s.bead!;
  const d = b.opened?.detail;
  const card = d ?? s.data?.board.cards.find((c) => c.id === b.id);
  const facts: Span[] = card ? [`P${card.priority} ${card.type} · ${stageLabel(card.stage)} · `, [statusPill(card), PILL[statusPill(card)] ?? 'dim']] : [];
  if (card?.needsYou) facts.push([' · needs you', 'warn']);
  else if (card?.live) facts.push([' · session live', 'good']);
  for (const x of [card?.repo, card?.branch, card?.pr && prRef(card.pr).text, d?.milestoneTitle]) if (x) facts.push(dim(` · ${x}`));
  return [[[b.id, 'accent'], ' ', [card?.title ?? '', 'bold']], facts, tabLine(TABS.map((t) => (b.unread?.includes(t) ? `${TAB_LABEL[t]} *` : TAB_LABEL[t])), TABS.indexOf(b.tab))];
}

const tabLine = (labels: string[], at: number): Line => labels.flatMap((l, i): Span[] => [i === at ? [` ${l} `, 'mark'] : ` ${l} `, ' ']);

/* ---------- overlays ---------- */

export function helpLines(s: State): Line[] {
  const cols = Math.max(...BINDINGS.map((b) => b.show.length)) + 2;
  const part = (title: string, where: 'all' | 'list' | 'bead'): Line[] => [
    [[title, 'head']],
    ...BINDINGS.filter((b) => b.where === where).flatMap((b) => wrap(b.help, Math.max(10, s.cols - cols - 2)).map((l, i): Line => ['  ', [pad(i ? '' : b.show, cols), 'accent'], l])),
  ];
  return [
    ...part('Everywhere', 'all'),
    [],
    ...part('In a list', 'list'),
    [],
    ...part('In a bead', 'bead'),
    [],
    [['While typing', 'head']],
    ['  ', [pad('Ctrl+S', cols), 'accent'], 'Send or create'],
    ['  ', [pad('Tab Shift+Tab', cols), 'accent'], 'Next or previous field'],
    ['  ', [pad('Esc', cols), 'accent'], 'Leave (asks if text would be lost)'],
    [],
    ['  ', ['●', 'good'], ' a Claude session is live   ', ['!', 'warn'], ' it waits for you'],
  ];
}

/** A text being typed, as lines with an indent, and where its cursor is among them. */
function field(e: Edit, cols: number, indent: number): { lines: Line[]; row: number; col: number } {
  const at = cursorOf(e, cols);
  return { lines: editLines(e.text, cols).map((l) => [' '.repeat(indent) + e.text.slice(l.start, l.end)]), row: at.row, col: at.col + indent };
}

/** The part of `lines` that shows `row`. */
function windowed(lines: Line[], row: number, page: number): { lines: Line[]; top: number } {
  const top = Math.max(0, Math.min(row - Math.floor(page / 2), lines.length - page));
  return { lines: lines.slice(top, top + page), top };
}

function pickPage(s: State, p: Picker, ticked?: readonly string[]): Frame {
  const items = picked(p);
  const rows = items.map((i, n): Line => {
    const at = ticked?.indexOf(i.value) ?? -1;
    const line: Line = [n === p.index ? '> ' : '  ', ticked ? (at < 0 ? '[ ] ' : '[x] ') : '', i.label, at === 0 ? dim('  primary') : ''];
    return n === p.index ? marked(line, s.cols) : line;
  });
  if (rows.length === 0) rows.push([dim(p.items.length ? '  No match.' : '  Nothing to pick.')]);
  const win = windowed(rows, p.index, pageRows(s) - 2);
  return { lines: [[[p.title, 'head']], p.query ? ['Search: ', [p.query, 'bold']] : [dim('Type to search.')], ...win.lines] };
}

const FIELD_LABEL: Record<FormField, string> = {
  title: 'Title', description: 'Description (optional)', acceptance: 'Acceptance criteria (optional, free text for now)',
  type: 'Type', priority: 'Priority', parent: 'Parent epic', milestone: 'Milestone', repos: 'Repos', create: '[ Create the bead ]',
};

function formPage(s: State, o: Extract<Overlay, { kind: 'form' }>): Frame {
  if (o.pick) return pickPage(s, o.pick, FORM_FIELDS[o.field] === 'repos' ? o.form.repos : undefined);
  const f = o.form;
  const lines: Line[] = [];
  let cursor: Frame['cursor'];
  let focus = 0;
  FORM_FIELDS.forEach((name, i) => {
    const on = i === o.field;
    const mark = on ? '> ' : '  ';
    if (on) focus = lines.length;
    if (name === 'title' || name === 'description' || name === 'acceptance') {
      lines.push([[`${mark}${FIELD_LABEL[name]}`, on ? 'head' : 'bold']]);
      const t = field(o.edits[name], textCols(s) - 2, 4);
      const hint = { title: 'What needs doing', description: DESCRIPTION_PLACEHOLDER, acceptance: ACCEPTANCE_PLACEHOLDER }[name];
      if (on) {
        cursor = { row: lines.length + t.row, col: t.col };
        focus = cursor.row;
      }
      lines.push(...(o.edits[name].text === '' ? [[dim(`    ${hint}`)] as Line] : t.lines));
    } else if (name === 'create') {
      lines.push([]);
      if (on) focus = lines.length;
      lines.push(on ? [mark, [FIELD_LABEL.create, 'mark']] : [mark, FIELD_LABEL.create]);
    } else {
      const milestone = s.data?.milestones.find((m) => m.id === f.milestone);
      const epic = s.data?.epics.find((e) => e.id === f.parent);
      const value = {
        type: f.type,
        priority: PRIORITIES.find(([n]) => n === f.priority)![1],
        parent: f.parent ? `${f.parent} ${epic?.title ?? ''}` : f.type === 'epic' ? 'none for an epic' : NO_PARENT_OPTION,
        milestone: f.milestone ? (milestone?.title ?? f.milestone) : 'No milestone',
        repos: f.repos.length ? f.repos.map((r, n) => (n === 0 ? `${r} (primary)` : r)).join(', ') : 'none',
      }[name];
      lines.push([[`${mark}${pad(FIELD_LABEL[name], 13)}`, on ? 'head' : 'bold'], on ? [` ${value} `, 'mark'] : ` ${value}`]);
      if (name === 'repos' && f.repos.length === 0) lines.push([dim(`    ${NO_REPO_NOTE}`)]);
      if (name === 'repos' && lacksPrimary(f.repos)) lines.push([[`    ${NEEDS_PRIMARY}`, 'warn']]);
    }
    const bad = name === 'create' ? undefined : o.errors[name as keyof typeof o.errors];
    if (bad) lines.push([[`    ${bad}`, 'bad']]);
  });
  const error = o.error ? told(o.error, s.cols, 'bad').slice(0, ERROR_ROWS) : [];
  const win = windowed(lines, focus, pageRows(s) - 1 - error.length);
  return {
    lines: [[['New bead', 'head']], ...error, ...win.lines],
    cursor: cursor && { row: cursor.row - win.top + 1 + error.length, col: cursor.col },
  };
}

/** The most lines a refused form or note gives to the reason; the text typed must stay in view. */
const ERROR_ROWS = 5;

function overlayPage(s: State, o: Overlay): Frame {
  switch (o.kind) {
    case 'help':
      return { lines: helpLines(s).slice(o.top, o.top + pageRows(s)) };
    case 'confirm':
      return { lines: [[[o.title, 'head']], [], ...o.lines.flatMap((l) => (l ? para(l, s.cols) : [[]]))] };
    case 'discard':
      return { lines: [[['Discard what you typed?', 'head']]] };
    case 'resume':
      return pickPage(s, o.pick);
    case 'note': {
      const t = field(o.edit, textCols(s), 0);
      const top: Line[] = [[[`Request changes to ${o.id}`, 'head']], ...(o.error ? told(o.error, s.cols, 'bad').slice(0, ERROR_ROWS) : [[dim('What should change in the spec or the criteria')] as Line])];
      const win = windowed(t.lines, t.row, pageRows(s) - top.length);
      return { lines: [...top, ...win.lines], cursor: { row: t.row - win.top + top.length, col: t.col } };
    }
    case 'form':
      return formPage(s, o);
    case 'filter':
      return { lines: [] };
  }
}

/* ---------- the whole screen ---------- */

/** The keys worth a reminder where the engineer is now. */
function hints(s: State): string {
  const o = s.over;
  if (o?.kind === 'form') return o.pick ? (FORM_FIELDS[o.field] === 'repos' ? 'Enter tick  Esc done' : 'Enter pick  Esc back') : 'Tab next field  Ctrl+S create  Esc leave';
  if (o?.kind === 'note') return 'Ctrl+S send  Esc leave';
  if (o?.kind === 'resume') return 'Enter resume  Esc back';
  if (o?.kind === 'filter') return 'Enter keep  Esc clear';
  if (o?.kind === 'help') return 'Up Down scroll  Esc back';
  if (o?.kind === 'confirm') return `y ${o.yes}  n cancel`;
  if (o) return `y discard${o.quit ? ' and quit' : ''}  n keep typing`;
  if (s.bead) {
    const d = s.bead.opened?.detail;
    const spec = d && approveState(d).show ? 'a approve  c request changes  ' : '';
    return `Esc back  Tab next tab  ${d?.status === 'closed' ? '' : `s start  r resume  ${spec}`}? keys`;
  }
  const more = { brief: '', board: '/ filter  x closed  ', epics: 'Space fold  / filter  x closed  ', milestones: 'Space fold  ', review: '' }[s.view];
  return `Enter open  Tab next view  n new  ${more}? keys  q quit`;
}

function top(s: State): Line[] {
  const review = s.data ? reviewRows(s.data.review).length : 0;
  const labels = VIEWS.map((v, i) => `${i + 1} ${VIEW_LABEL[v]}${v === 'review' && review ? ` (${review})` : ''}`);
  const all = tabLine(labels, VIEWS.indexOf(s.view));
  // Too narrow for all five: the one on screen, and how to reach the others.
  const views: Line = width(lineText(all)) <= s.cols ? all : [[` ${labels[VIEWS.indexOf(s.view)]} `, 'mark'], dim('  1-5 other views')];
  const wip = s.data?.board.wip;
  const left: Line = wip ? [dim(`Build ${wip.build}/${wip.limits.build} · Review ${wip.review}/${wip.limits.review}`)] : [];
  const right: Line = s.problem ? [['not refreshed', 'bad']] : [dim(s.loading ? 'reading...' : s.data ? `read ${clock(s.data.at)}` : '')];
  const filter: Line = s.filter.text && !s.over && (s.view === 'board' || s.view === 'epics') ? [[`  filter: ${s.filter.text}`, 'accent']] : [];
  return [views, sides([...left, ...filter], right, s.cols)];
}

/** The state as a full screen of exactly `rows` lines. */
export function render(s: State): Frame {
  if (tooSmall(s)) {
    const lines: Line[] = [[`Strand needs ${MIN_COLS}x${MIN_ROWS}.`], [`This terminal is ${s.cols}x${s.rows}.`], ['Make it larger, or q quits.']];
    return { lines: fill(lines.slice(0, Math.max(1, s.rows)), s.rows) };
  }
  const page = pageRows(s);
  const question = s.over?.kind === 'confirm' || s.over?.kind === 'discard';
  let body: Line[];
  let cursor: Frame['cursor'];
  if (s.over && s.over.kind !== 'filter') {
    const f = overlayPage(s, s.over);
    body = f.lines;
    cursor = f.cursor && { row: f.cursor.row + 2, col: f.cursor.col };
  } else if (s.bead) {
    body = [...beadHead(s), ...detailLines(s).slice(s.bead.top, s.bead.top + bodyRows(s))];
  } else if (s.data) {
    const { key, top: from } = s.lists[s.view];
    body = rowsOf(s)
      .flatMap((r) => (r.key !== undefined && r.key === key ? r.lines.map((l, i) => marked(i === 0 ? ['>', ...cutFirst(l)] : l, s.cols)) : r.lines))
      .slice(from, from + page);
  } else body = [[dim(s.problem ? '' : 'Reading the tracker...')]];
  let message = messageLines(s);
  if (s.over?.kind === 'filter') {
    const label = 'Filter by id or title: ';
    const t = field(s.over.edit, 10_000, 0);
    // The end of a long filter is what is being typed.
    const shift = Math.max(0, label.length + t.col - s.cols + 1);
    message = [[label.slice(0, Math.max(0, label.length - shift)), s.over.edit.text.slice(Math.max(0, shift - label.length))]];
    cursor = { row: s.rows - 2, col: label.length + t.col - shift };
  }
  return { lines: [...top(s), ...fill(body.slice(0, page), page), ...message, [question ? hints(s) : dim(hints(s))]], cursor };
}

const fill = (lines: Line[], n: number): Line[] => [...lines, ...Array.from({ length: Math.max(0, n - lines.length) }, (): Line => [])];

/** The line without its first cell, which the selection mark takes. Every selectable line starts with a space or a fold mark. */
function cutFirst(l: Line): Line {
  const [first, ...rest] = l;
  const [t, style] = typeof first === 'string' ? [first, undefined] : first!;
  return [style ? [t.slice(1), style] : t.slice(1), ...rest];
}
