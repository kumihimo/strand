// What the TUI shows: the state as lines. Pure. How beads are grouped, ordered and worded comes from the cockpit's own
// modules (ui/src/lib), so the two never disagree.
import type { BeadCard, Epic, Milestone } from '../cockpit/model.ts';
import { colourName } from '../core/epic-colour.ts';
import { reviewLines } from '../core/review.ts';
import { isContainer } from '../../ui/src/lib/containers.ts';
import { localMinute } from '../../ui/src/lib/date.ts';
import { COLUMNS, approveState, criteriaRows, hasProseLines, newestFirst, prRef, relationGroups } from '../../ui/src/lib/detail.ts';
import { STAGE_ORDER, applyEpics, boardColumns } from '../../ui/src/lib/filter.ts';
import { newsLabels, newsNote, sessionLight, stageLabel, statusPill, wipState } from '../../ui/src/lib/format.ts';
import { dueText } from '../../ui/src/lib/milestones.ts';
import { epicEmptyText, epicProgress, milestoneProgress, percentText } from '../../ui/src/lib/progress.ts';
import { liveElsewhere } from '../../ui/src/lib/terminal.ts';
import { ACCEPTANCE_PLACEHOLDER, DESCRIPTION_PLACEHOLDER, NEEDS_PRIMARY, NO_PARENT_OPTION, NO_REPO_NOTE, PRIORITIES, approveCount, epicSegments, lacksPrimary } from '../../ui/src/lib/views.ts';
import { cursorOf, editLines, type Edit } from './edit.ts';
import { BINDINGS, MIN_COLS, MIN_ROWS, TABS, VIEWS, addPicker, formFields, isText, picked, tooSmall, type FormField, type Overlay, type Picker, type State, type Tab, type View } from './state.ts';
import { cleanLine, lineText, marked, pad, truncate, width, wrap, type Line, type Span, type Style } from './text.ts';

/** `cursor` is set while text is typed: the only time the cursor shows. */
export type Frame = { lines: Line[]; cursor?: { row: number; col: number } };

/** One entry of a list: what it opens and folds, and its lines. Only one with a key can be selected. */
export type Row = { key?: string; bead?: string; folds?: string; lines: Line[] };

const VIEW_LABEL: Record<View, string> = { board: 'Board', epics: 'Epics', milestones: 'Milestones' };
const TAB_LABEL: Record<Tab, string> = { story: 'Story', criteria: 'Criteria', spec: 'Spec', activity: 'Activity', review: 'Review' };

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
  const news = c ? newsLabels(c) : [];
  const right: Line = i.right ?? (pill ? [...(news.length > 0 ? [[`${news.join(' · ')} · `, 'warn'] as Span] : []), [pill, PILL[pill] ?? 'dim']] : []);
  const left: Line = [' '.repeat(1 + (i.indent ?? 0)), mark, ' ', [pad(cleanLine(i.id), idCols), 'accent'], i.priority === undefined ? '' : ` P${i.priority}`, ' ', i.title];
  const lines: Line[] = [sides(left, right, s.cols)];
  if (i.under) lines.push([' '.repeat(4 + (i.indent ?? 0)), dim(i.under)]);
  return { key: i.key, bead: i.id, folds: i.folds, lines };
}

const idCols = (ids: readonly string[]): number => Math.min(20, Math.max(0, ...ids.map((id) => width(cleanLine(id)))));

/** The rows of the view on screen. The filter and the closed toggle are the cockpit's own (ui/src/lib/filter.ts). */
export function rowsOf(s: State): Row[] {
  if (!s.data) return [];
  const rows = { board: boardRows, epics: epicRows, milestones: milestoneRows }[s.view](s, s.data);
  // The first heading needs no space above it.
  const first = rows[0];
  return first && first.lines[0]?.length === 0 ? [{ ...first, lines: first.lines.slice(1) }, ...rows.slice(1)] : rows;
}

type D = NonNullable<State['data']>;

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
    out.push(...shown.map((c) => item(s, cols, { key: c.id, id: c.id, title: c.title, priority: c.priority, card: c, under: pullOf(c, s.cols - 4) })));
  }
  return out;
}

/** Where the pull request of a bead in review is, and that its CI is not known: the address gives way, in `max` cells. */
function pullOf(c: BeadCard, max: number): string | undefined {
  if (c.stage !== 'review' || !c.pr) return undefined;
  const pr = prRef(c.pr);
  const ci = c.ciUnknown ? ' · CI unknown' : '';
  const room = max - width(ci);
  const number = `#${c.pr.number}`;
  const at = [pr.url, pr.text].find((x) => x && width(x) <= room) ?? `${truncate(`${c.pr.owner}/${c.pr.repo}`, room - width(number))}${number}`;
  return `${at}${ci}`;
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
  const shown = applyEpics(d.epics, s.filter, undefined, s.keep);
  if (d.epics.length === 0) return [note('No epics yet. N makes one.')];
  if (shown.length === 0) return [note(s.filter.text ? 'No epic has a bead that matches the filter.' : 'Every epic is closed. x shows them.')];
  const cols = idCols(shown.flatMap((e) => e.children.map((c) => c.id)));
  return shown.flatMap((e: Epic) => {
    const n = Object.fromEntries(epicSegments(e).map((x) => [x.key, x.n]));
    const percent = percentText(epicProgress(e), epicEmptyText(e));
    const counts = e.total === 0 ? percent : `${percent} · ${n.closed ?? 0}/${e.total} closed · ${n.inProgress ?? 0} in progress · ${n.ready ?? 0} ready · ${n.blocked ?? 0} blocked${n.other ? ` · ${n.other} other` : ''}`;
    const head: Row = { key: e.id, bead: e.id, folds: e.id, lines: [[' ', foldMark(s, e.id), [e.id, 'accent'], ` P${e.priority} `, [e.title, 'bold'], ...(e.status === 'closed' ? [dim('  closed')] : [])], ['   ', dim(counts)]] };
    if (e.total === 0 || s.folded.includes(e.id)) return [head];
    return [head, ...(e.children.length ? children(s, e.id, e.children, cols) : [note('  All children are closed. x shows them.')])];
  });
}

function milestoneRows(s: State, d: D): Row[] {
  if (d.milestones.length === 0) return [note('No milestones yet. N makes one.')];
  const cols = idCols(d.milestones.flatMap((m) => [...m.children, ...m.epics].map((c) => c.id)));
  return d.milestones.flatMap((m: Milestone) => {
    const due = dueText(m);
    const percent = percentText(milestoneProgress(m));
    const counts = m.total === 0 ? percent : [percent, `${m.done}/${m.total} done`, ...STAGE_ORDER.filter((x) => x !== 'done' && m.counts[x] > 0).map((x) => `${stageLabel(x)} ${m.counts[x]}`)].join(' · ');
    const status: Line = m.status === 'closed' ? [dim('  closed')] : due ? [[`  ${due.text}`, due.overdue ? 'bad' : 'dim']] : [dim('  no due date')];
    const head: Row = { key: m.id, bead: m.id, folds: m.id, lines: [[' ', foldMark(s, m.id), [m.id, 'accent'], ' ', [m.title, 'bold'], ...status], ['   ', dim(counts)]] };
    if (s.folded.includes(m.id)) return [head];
    // An epic in it is not counted: its beads are in the milestone only by themselves.
    const epics = m.epics.map((c) => item(s, cols, { key: `${m.id}/${c.id}`, id: c.id, title: c.title, priority: c.priority, card: c, right: [dim(`epic${c.status === 'closed' ? ' · closed' : ''}`)], folds: m.id, indent: 2 }));
    return [head, ...children(s, m.id, m.children, cols), ...epics];
  });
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
      out.push(...(d.description?.trim() ? para(d.description, s.cols) : [[dim('No story written yet.')]]));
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
      if (d.planApprovedAt) out.push([dim(`Plan approved ${localMinute(d.planApprovedAt)}`)], []);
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
      if (d.news) out.push(...told(newsNote(d)!, s.cols, 'warn'), []);
      out.push([['Sessions', 'head']]);
      if (hostProblem) out.push(...told(hostProblem, s.cols, 'warn'));
      if (terminals.some((t) => t.beadId === d.id && !t.exited)) out.push([['A session runs in the desktop app.', 'good']]);
      else if (liveElsewhere(d, terminals, d.id)) out.push(...told('The tracker lists a live session for this bead that is not in the desktop app.', s.cols, 'warn'));
      if (d.sessions.length === 0) out.push([dim('No sessions recorded.')]);
      for (const x of [...d.sessions].reverse()) out.push([`${localMinute(x.startedAt)} `, dim(x.sessionId), ' ', x.endedAt ? dim(x.archived ? 'archived' : 'ended') : ['live', 'good']]);
      out.push([], [['Comments', 'head']]);
      if (d.comments.length === 0) out.push([dim('No comments yet.')]);
      for (const c of newestFirst(d.comments)) out.push([dim(`${localMinute(c.created_at)} ${c.author}`)], ...para(c.text, s.cols, 2));
      return out;
    }
    case 'review': {
      const { review } = b.opened;
      if (!review) return [...out, [dim('Only a bead with code of its own has a review.')]];
      // Cleaned already, and wrapped like any text of a bead: a finding cannot draw on the screen.
      out.push(...reviewLines(review).flatMap((l): Line[] => (l === '' ? [[]] : para(l.trimStart(), s.cols, l.length - l.trimStart().length))));
      if (d.status !== 'closed') out.push([], [dim(review.run?.state === 'running' ? 'v stops it. R reads it again.' : 'v chooses the tier and starts a review.')]);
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
  for (const x of card ? newsLabels(card) : []) facts.push([` · ${x}`, 'warn']);
  if (s.data?.board.cards.find((c) => c.id === b.id)?.reviewing) facts.push([' · reviewing', 'accent']);
  for (const x of [card?.repo, card?.branch, card?.pr && prRef(card.pr).text, d?.milestoneTitle, d && dueText(d)?.text]) if (x) facts.push(dim(` · ${x}`));
  return [[[b.id, 'accent'], ' ', [card?.title ?? '', 'bold']], facts, tabLine(TABS.map((t) => (b.unread?.includes(t) ? `${TAB_LABEL[t]} *` : TAB_LABEL[t])), TABS.indexOf(b.tab), s.cols)];
}

/** Tabs on one line, close together when they would not fit. */
function tabLine(labels: string[], at: number, cols = Infinity): Line {
  const pad = labels.reduce((n, l) => n + width(l) + 3, -1) > cols ? '' : ' ';
  return labels.flatMap((l, i): Span[] => [i === at ? [`${pad}${l}${pad}`, 'mark'] : `${pad}${l}${pad}`, ' ']);
}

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

/** `marks`: the first ticked one is the primary. */
function pickPage(s: State, p: Picker, ticked?: readonly string[], { marks = true, rows: page = pageRows(s) } = {}): Frame {
  const items = picked(p);
  const rows = items.map((i, n): Line => {
    const at = ticked?.indexOf(i.value) ?? -1;
    const line: Line = [n === p.index ? '> ' : '  ', ticked ? (at < 0 ? '[ ] ' : '[x] ') : '', i.label, marks && at === 0 ? dim('  primary') : ''];
    return n === p.index ? marked(line, s.cols) : line;
  });
  if (rows.length === 0) rows.push([dim(p.items.length ? '  No match.' : '  Nothing to pick.')]);
  const win = windowed(rows, p.index, page - 2);
  return { lines: [[[p.title, 'head']], p.query ? ['Search: ', [p.query, 'bold']] : [dim('Type to search.')], ...win.lines] };
}

const FIELD_LABEL: Record<FormField, string> = {
  title: 'Title', description: 'Story (optional)', due: 'Due date, YYYY-MM-DD (optional)', acceptance: 'Acceptance criteria (optional, free text for now)',
  type: 'Type', priority: 'Priority', parent: 'Parent epic', milestone: 'Milestone', repos: 'Repos', colour: 'Colour', create: '',
};
const HINT = {
  bead: { title: 'What needs doing', description: DESCRIPTION_PLACEHOLDER, acceptance: ACCEPTANCE_PLACEHOLDER, due: '' },
  epic: { title: 'What the beads in it add up to', description: 'none', acceptance: ACCEPTANCE_PLACEHOLDER, due: '' },
  milestone: { title: 'MVP', description: 'none', acceptance: '', due: 'none' },
};

function formPage(s: State, o: Extract<Overlay, { kind: 'form' }>): Frame {
  if (o.pick) return pickPage(s, o.pick, formFields(o)[o.field] === 'repos' ? o.form.repos : undefined);
  const f = o.form;
  const create = o.base ? '[ Save ]' : `[ Create the ${o.of} ]`;
  const lines: Line[] = [];
  let cursor: Frame['cursor'];
  let focus = 0;
  formFields(o).forEach((name, i) => {
    const on = i === o.field;
    const mark = on ? '> ' : '  ';
    if (on) focus = lines.length;
    if (isText(name)) {
      lines.push([[`${mark}${FIELD_LABEL[name]}`, on ? 'head' : 'bold']]);
      const t = field(o.edits[name], textCols(s) - 2, 4);
      const hint = HINT[o.of][name];
      if (on) {
        cursor = { row: lines.length + t.row, col: t.col };
        focus = cursor.row;
      }
      lines.push(...(o.edits[name].text === '' ? [[dim(`    ${hint}`)] as Line] : t.lines));
    } else if (name === 'create') {
      lines.push([]);
      if (on) focus = lines.length;
      lines.push(on ? [mark, [create, 'mark']] : [mark, create]);
    } else {
      const milestone = s.data?.milestones.find((m) => m.id === f.milestone);
      const epic = s.data?.epics.find((e) => e.id === f.parent);
      const value = {
        type: f.type,
        priority: PRIORITIES.find(([n]) => n === f.priority)![1],
        parent: f.parent ? `${f.parent} ${epic?.title ?? ''}` : NO_PARENT_OPTION,
        milestone: f.milestone ? (milestone?.title ?? f.milestone) : 'No milestone',
        colour: colourName(f.colour),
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
    lines: [[[o.base ? `Edit ${o.of} ${o.base.id}` : `New ${o.of}`, 'head']], ...error, ...win.lines],
    cursor: cursor && { row: cursor.row - win.top + 1 + error.length, col: cursor.col },
  };
}

/** The most lines a refused form or note gives to the reason; the text typed must stay in view. */
const ERROR_ROWS = 5;

/** All of a question; a small terminal shows a part and scrolls. */
export const confirmLines = (s: State, o: Extract<Overlay, { kind: 'confirm' }>): Line[] => [...told(o.title, s.cols, 'head'), [], ...o.lines.flatMap((l): Line[] => (l ? para(l, s.cols) : [[]]))];

function overlayPage(s: State, o: Overlay): Frame {
  switch (o.kind) {
    case 'help':
      return { lines: helpLines(s).slice(o.top, o.top + pageRows(s)) };
    case 'confirm':
      return { lines: confirmLines(s, o).slice(o.top ?? 0, (o.top ?? 0) + pageRows(s)) };
    case 'discard':
      return { lines: [[[o.over.kind === 'add' ? 'Leave without adding the ticked beads?' : 'Discard what you typed?', 'head']]] };
    case 'add': {
      const error = o.error ? told(o.error, s.cols, 'bad').slice(0, ERROR_ROWS) : [];
      const f = pickPage(s, addPicker(o), o.ticked, { marks: false, rows: pageRows(s) - error.length });
      return { lines: [f.lines[0]!, ...error, ...f.lines.slice(1)] };
    }
    case 'resume':
    case 'tier':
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
  if (o?.kind === 'form') return o.pick ? (formFields(o)[o.field] === 'repos' ? 'Enter tick  Esc done' : 'Enter pick  Esc back') : `Tab next field  Ctrl+S ${o.base ? 'save' : 'create'}  Esc leave`;
  if (o?.kind === 'add') return `Enter tick  Ctrl+S add ${o.ticked.length}  Esc leave  Tab ${o.closed ? 'open only' : 'closed too'}`;
  if (o?.kind === 'note') return 'Ctrl+S send  Esc leave';
  if (o?.kind === 'resume') return 'Enter resume  Esc back';
  if (o?.kind === 'tier') return 'Enter choose  Esc back';
  if (o?.kind === 'filter') return 'Enter keep  Esc clear';
  if (o?.kind === 'help') return 'Up Down scroll  Esc back';
  if (o?.kind === 'confirm') return `y ${o.yes}  n cancel${confirmLines(s, o).length > pageRows(s) ? '  Up Down scroll' : ''}`;
  if (o) return `y discard${o.quit ? ' and quit' : ''}  n ${o.over.kind === 'add' ? 'stay' : 'keep typing'}`;
  if (s.bead) {
    const d = s.bead.opened?.detail;
    const spec = d && approveState(d).show ? 'a approve  c request changes  ' : '';
    if (d && isContainer(d.type)) return d.status === 'closed' ? 'Esc back  ? keys  O reopen  D delete' : 'Esc back  ? keys  e edit  A add beads  C close  D delete';
    return `Esc back  Tab next tab  ${d?.status === 'closed' ? '' : `s start  r resume  ${spec}v review  `}? keys`;
  }
  if (s.view !== 'board') return `Enter open  ? keys  N new  e edit  A add  t take out  C close  ${s.view === 'epics' ? 'x closed  ' : ''}q quit`;
  const more = '/ filter  x closed  ';
  return `Enter open  Tab next view  n new  ${more}? keys  q quit`;
}

function top(s: State): Line[] {
  const approve = s.data ? approveCount(s.data.board.cards) : 0;
  const labels = VIEWS.map((v, i) => `${i + 1} ${VIEW_LABEL[v]}${v === 'board' && approve ? ` (${approve} to approve)` : ''}`);
  const all = tabLine(labels, VIEWS.indexOf(s.view));
  // Too narrow for all three: the one on screen, and how to reach the others.
  const views: Line = width(lineText(all)) <= s.cols ? all : [[` ${labels[VIEWS.indexOf(s.view)]} `, 'mark'], dim('  1-3 views')];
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
