import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { parseSync } from 'vite';
import type { BeadStart } from '../src/cockpit/model.ts';
import { NO_STORY, NO_TEXT, hoverText, movesFocus } from '../ui/src/lib/hover.ts';
import { UI, isNode, kids, nameOf, tagsOf, where, type Node, type Tag } from './fixtures/jsx.ts';

const starts = new Map<string, BeadStart>(
  [
    { id: 't-e', title: 'Orders epic' },
    { id: 't-1', title: 'Filter orders', story: 'As a buyer, I want a filter.', epic: 't-e' },
    { id: 't-2', title: 'Loose', story: 'On its own.' },
    { id: 't-3', title: 'Bare', epic: 't-e' },
    { id: 't-4', title: 'Lost', story: 'Its epic is not known yet.', epic: 't-x' },
  ].map((b) => [b.id, b]),
);

test('AT-6 the hover has the title of the epic, and none for a bead with no epic', () => {
  assert.deepEqual(hoverText(starts, 't-1'), { story: 'As a buyer, I want a filter.', epic: 'Orders epic' });
  assert.deepEqual(hoverText(starts, 't-2'), { story: 'On its own.' });
  assert.deepEqual(hoverText(starts, 't-4'), { story: 'Its epic is not known yet.' });
  assert.deepEqual(hoverText(starts, 't-1', true), { title: 'Filter orders', story: 'As a buyer, I want a filter.', epic: 'Orders epic' });
});

test('AT-3 a bead with no story says so, and a bead the page does not know has no hover', () => {
  assert.equal(NO_STORY, 'No story written yet.');
  assert.deepEqual(hoverText(starts, 't-3'), { story: NO_STORY, epic: 'Orders epic' });
  assert.deepEqual(hoverText(new Map([['t-5', { id: 't-5', title: 'Odd', story: '' }]]), 't-5'), { story: NO_TEXT });
  assert.equal(hoverText(starts, 't-9'), undefined);
});

test('AT-7 an epic says its own title', () => {
  assert.deepEqual(hoverText(starts, 't-e', true), { title: 'Orders epic', story: NO_STORY });
});

test('AT-4 only a key that moves the focus opens it', () => {
  for (const k of ['Tab', 'ArrowDown', 'ArrowLeft', 'Home', 'End']) assert.equal(movesFocus(k), true, k);
  for (const k of ['Enter', 'Escape', ' ', 'a', 'F6']) assert.equal(movesFocus(k), false, k);
});

/* ---------- every view uses it ---------- */

/** The functions that make the address of a bead, an epic or a milestone, and the one that opens a bead. */
const OPENS = new Set(['beadHref', 'epicHref', 'milestoneHref', 'routeHref', 'openBead']);
/** The address itself. Only these two files make and read it. */
const ROUTES = new Set(['lib/route.ts', 'useRoute.ts']);
/** `file: what`, how often, and why it has no hover. One more in the same file is a new decision. */
const KEPT: Record<string, [uses: number, why: string]> = {
  'App.tsx: openBead': [2, 'opens a bead that was picked in Sessions or has just been made: nothing there to point at'],
  'App.tsx: epicHref': [1, 'the same, for a new epic'],
  'App.tsx: milestoneHref': [1, 'the same, for a new milestone'],
  'views/Board.tsx: openBead': [1, 'after a drop on Specify; the card has the hover'],
  'components/SessionsMenu.tsx: r.beadId': [1, 'a menu of sessions, not of beads. Its Escape and its arrow keys are the menu\'s'],
  'components/RelationsDialog.tsx: d.id': [1, 'the bead of the drawer, whose story is open beside it'],
  'App.tsx: route.beadId': [1, 'words for a screen reader only'],
  'components/Artefacts.tsx: beadId': [1, 'a folder of the bead in the drawer'],
  'components/BeadActions.tsx: d.id': [2, 'the questions about the bead of the drawer'],
  'components/EditBead.tsx: base.id': [1, 'the title of the form with the bead\'s own story in it'],
  'components/EditBead.tsx: e.id': [1, 'a choice of a native list, which the system draws'],
  'components/NewBead.tsx: e.id': [1, 'the same'],
  'components/BeadHover.tsx: shown.epic': [1, 'the hover itself'],
  'views/Epics.tsx: epic.title': [1, 'the heading of the page of that epic; its id beside it has the hover'],
  'components/CopyId.tsx: id': [2, 'the id of the drawer\'s own bead. Its tooltip says that a press copies it'],
  'views/BeadDetail.tsx: id': [2, 'the same bead, while it loads'],
};

/** BeadLink is a link in a BeadHover: the rule for `beadHref` checks its own file. */
const inHover = (parents: Tag[]) => parents.some((p) => ['BeadHover', 'BeadLink'].includes(p.name));
/** What an expression shows when it is the id of a bead: `id`, `beadId`, `c.id`, `card.parent`, also in a condition or a template. */
function idsIn(n: Node, src: string): string[] {
  if (n.type === 'Identifier') return /^(?:id|beadId)$/.test(String(n.name)) ? [String(n.name)] : [];
  if (n.type === 'ChainExpression') return idsIn(n.expression as Node, src);
  // The title of another bead: `card.epic.title`, `lane.milestone.title`.
  if (n.type === 'MemberExpression' && (n.property as Node).name === 'title') return /\b(?:epic|milestone)[?!]?\.title$/.test(src.slice(n.start, n.end)) ? [src.slice(n.start, n.end)] : [];
  if (n.type === 'MemberExpression') return /^(?:id|beadId|parent|epic)$/.test(String((n.property as Node).name)) ? [src.slice(n.start, n.end)] : [];
  if (n.type === 'ConditionalExpression') return [n.consequent, n.alternate].flatMap((x) => idsIn(x as Node, src));
  if (n.type === 'LogicalExpression') return [...(n.operator === '&&' ? [] : idsIn(n.left as Node, src)), ...idsIn(n.right as Node, src)];
  if (n.type === 'TemplateLiteral') return (n.expressions as Node[]).flatMap((x) => idsIn(x, src));
  return [];
}

/**
 * Places that show or open a bead with no BeadHover around them. It reads the source of one file, so it cannot see a
 * bead shown only by its own title, or an id or a title under another name: a review of the screen finds those.
 */
function without(file: string, src: string): { what: string; at: string }[] {
  const out: { what: string; at: string }[] = [];
  const line = (n: Node) => `${file}:${src.slice(0, n.start).split('\n').length}`;
  // Which elements are around each part of the source.
  const tags = tagsOf(file, src);
  const around = (n: Node) => tags.filter((t) => t.node.start <= n.start && t.node.end >= n.end && !(t.node.start === n.start && t.node.end === n.end));
  const covered = (n: Node) => inHover(around(n));
  const walk = (n: Node) => {
    if (n.type === 'ImportDeclaration') {
      // A second name for one of them would hide it.
      for (const s of n.specifiers as Node[]) if (s.type === 'ImportSpecifier' && OPENS.has(String((s.imported as Node).name)) && (s.local as Node).name !== (s.imported as Node).name) out.push({ what: `${String((s.imported as Node).name)} under another name`, at: line(s) });
      return;
    }
    if (n.type === 'Identifier' && OPENS.has(String(n.name)) && !covered(n)) out.push({ what: String(n.name), at: line(n) });
    // An address written out.
    const text = n.type === 'Literal' ? n.value : n.type === 'TemplateElement' ? (n.value as { raw: string }).raw : undefined;
    if (typeof text === 'string' && /[?&]bead=|#\/(?:board|epics|milestones)\//.test(text)) out.push({ what: 'an address', at: line(n) });
    if (n.type === 'JSXElement' || n.type === 'JSXFragment') {
      for (const c of n.children as Node[]) {
        if (c.type === 'JSXExpressionContainer' && !covered(c)) for (const what of idsIn(c.expression as Node, src)) out.push({ what, at: line(c) });
      }
    }
    if (n.type === 'JSXAttribute' && nameOf(n.name) === 'data-bead-id' && !covered(n)) out.push({ what: 'data-bead-id', at: line(n) });
    for (const k of kids(n)) walk(k);
  };
  walk(parseSync(file, src).program as unknown as Node);
  // A second, native tooltip on what has the hover already.
  for (const t of tags) if (t.name === 'BeadHover') for (const c of t.node.children as Node[]) if (isNode(c) && c.type === 'JSXElement' && tags.find((x) => x.node.start === c.start)!.props.has('title')) out.push({ what: 'a title', at: where(t, 'title') });
  return out;
}

const files = readdirSync(UI, { recursive: true, encoding: 'utf8' })
  .map((f) => f.replaceAll(path.sep, '/'))
  .filter((f) => /\.tsx?$/.test(f) && !f.startsWith('components/ui/') && !ROUTES.has(f));
const found = files.flatMap((f) => without(f, readFileSync(path.join(UI, f), 'utf8')).map((x) => ({ ...x, key: `${f}: ${x.what}` })));

test('AT-5 every view that shows a bead has the hover on it', () => {
  assert.deepEqual(found.filter((x) => !Object.hasOwn(KEPT, x.key)).map((x) => `${x.at}: ${x.what} with no BeadHover`), []);
});

test('AT-5 what is kept without it is there as often as it says, and no more', () => {
  const now = Object.fromEntries(Object.keys(KEPT).map((k) => [k, found.filter((x) => x.key === k).length]));
  assert.deepEqual(now, Object.fromEntries(Object.entries(KEPT).map(([k, [uses]]) => [k, uses])));
});

test('AT-5 a new view without it is found out', () => {
  const count = (jsx: string) => without('views/New.tsx', `const x = ${jsx};`).length;
  for (const jsx of [
    '<a href={beadHref(route, c.id)}>{c.title}</a>',
    '<a href={epicHref(route, e)}>x</a>',
    '<a href={milestoneHref(route, m)}>x</a>',
    '<a href={routeHref({ view: "board", beadId })}>x</a>',
    '<Button onClick={() => openBead(c)}>Open</Button>',
    '<a href={`#/board?bead=${c}`}>x</a>',
    '<a href={"#/epics/" + e}>x</a>',
    '<td>{c.id}</td>',
    '<>{id}</>',
    '<b>{on && c.id}</b>',
    '<b>{c.parent ?? "none"}</b>',
    '<b>{`⤴ ${c.parent}`}</b>',
    '<b>{g.epic}</b>',
    '<h4>{lane.milestone.title}</h4>',
    '<b>{c.epic?.title ?? ""}</b>',
    '<tr data-bead-id={c} />',
    '<BeadHover id={c.id}><a title="Open">x</a></BeadHover>',
    // Beside it is not in it.
    '<div><BeadHover id={c.id}><b>x</b></BeadHover><i>{c.id}</i></div>',
  ]) assert.equal(count(jsx), 1, jsx);
  assert.equal(without('views/New.tsx', "import { beadHref as to } from '../lib/route.ts';").length, 1);
  for (const jsx of ['<BeadLink id={c.id} />', '<BeadHover id={c.id}><Badge asChild><a href={beadHref(route, c.id)}>{c.id}</a></Badge></BeadHover>', '<p>{c.title}</p>', '<a href={viewHref(route, "board")}>Board</a>']) assert.equal(count(jsx), 0, jsx);
});

test('AT-5 only the one component draws it', () => {
  const uses = files.filter((f) => readFileSync(path.join(UI, f), 'utf8').match(/\bhoverText\(|\.story\b/));
  assert.deepEqual(uses.sort(), ['components/BeadHover.tsx', 'lib/hover.ts']);
});
