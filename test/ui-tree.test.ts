import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { BeadCard } from '../src/cockpit/model.ts';
import type { EpicTree, TreeLink, TreeNode } from '../src/cockpit/epic-tree.ts';
import { DEFAULT_VIEW } from '../ui/src/lib/filter.ts';
import {
  LINES, LOOSE_MIN, NODE_W, READABLE, beadName, hiddenText, layoutTree, nextBead, reveal, treeNotes, treeView, underText, visibleTree, wholeView,
  type TreeLayout,
} from '../ui/src/lib/tree.ts';

const card = (id: string, o: Partial<BeadCard> = {}): BeadCard => ({
  id, title: `Title of ${id}`, type: 'task', priority: 2, status: 'open', stage: 'backlog', ready: false, blockedBy: [], context: [], live: false,
  needsYou: false, held: false, awaitingApproval: false, ciUnknown: false, labels: [], ...o,
});
const link = (s: string): TreeLink => {
  const [, from, mark, to] = /^(\w[\w-]*)([>~^])(\w[\w-]*)$/.exec(s)!;
  return { kind: mark === '>' ? 'blocks' : mark === '~' ? 'related' : 'parent', from: from!, to: to! };
};
/** The epic `e` with these beads in it. `a>b`: a blocks b; `a~b`: related; `a^b`: a is the parent of b. `!x`: outside; `x!`: closed. */
function tree(ids: string, links = ''): EpicTree {
  const nodes: TreeNode[] = [{ card: card('e', { type: 'epic' }) }];
  const all: TreeLink[] = [];
  for (const raw of ids.split(' ').filter(Boolean)) {
    const id = raw.replaceAll('!', '');
    nodes.push({ card: card(id, raw.endsWith('!') ? { status: 'closed', stage: 'done' } : {}), ...(raw.startsWith('!') ? { outside: true as const } : {}) });
    if (!raw.startsWith('!')) all.push(link(`e^${id}`));
  }
  return { id: 'e', nodes, links: [...all, ...links.split(' ').filter(Boolean).map(link)], lost: 0, gates: 0 };
}
const lay = (t: EpicTree): TreeLayout => layoutTree(visibleTree(t, { ...DEFAULT_VIEW, hideClosed: false }));
const at = (l: TreeLayout, id: string) => l.nodes.find((n) => n.id === id)!;
const lines = (l: TreeLayout) => l.lines.map((x) => `${x.from}${x.kind === 'blocks' ? '>' : x.kind === 'related' ? '~' : '^'}${x.to}${x.cycle ? ' cycle' : ''}`).sort();

/** No bead twice, none over another or over a box it is not in, and every line from left to right unless it closes a circle. */
function sound(l: TreeLayout, ids: string[]) {
  assert.deepEqual(l.nodes.map((n) => n.id).sort(), [...ids].sort());
  assert.equal(new Set(l.lines.map((x) => x.id)).size, l.lines.length);
  for (const [i, a] of l.nodes.entries()) {
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= l.width && a.y + a.h <= l.height, `${a.id} is in the picture`);
    for (const b of l.nodes.slice(i + 1)) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.id} is over ${b.id}`);
  }
  for (const x of l.lines) {
    assert.ok(!x.cycle || x.kind !== 'related', 'related beads have no order, so no cycle');
    assert.doesNotMatch(x.path, /NaN|undefined|Infinity/);
    if (x.kind === 'related' || !x.to) continue;
    const [from, to] = [at(l, x.from), at(l, x.to)];
    const back = from.x > to.x;
    assert.ok(back || (!x.cycle && from.x + from.w < to.x), `${x.id} runs from left to right`);
    // The mark is at the end of the path, so the path has to end at the bead that waits.
    const n = x.path.match(/-?[\d.]+/g)!.map(Number);
    const [startX, endX] = [n[0]!, n.at(-2)!];
    if (back) assert.ok(startX <= from.x && startX > to.x + to.w && endX >= to.x + to.w && endX < from.x, `${x.id} ends at the bead that waits`);
    else assert.ok(startX >= from.x + from.w && endX <= to.x, `${x.id} ends at the bead that waits`);
  }
}

test('AT-3 beads are in layers from left to right: each is right of all it waits for', () => {
  const l = lay(tree('a b c d', 'a>b b>c a>c d~a'));
  sound(l, ['e', 'a', 'b', 'c', 'd']);
  assert.deepEqual(['e', 'a', 'b', 'c'].map((id) => at(l, id).layer), [0, 1, 2, 3]);
  assert.equal(new Set(['a', 'd'].map((id) => at(l, id).x)).size, 1, 'one layer is one column');
  // The parent line goes to the first beads. The others hang on them, and a note says so.
  assert.deepEqual(lines(l), ['a>b', 'a>c', 'b>c', 'd~a', 'e^a', 'e^d']);
  assert.equal(l.leftOut, 2);
});

test('AT-3 the three kinds of line differ without their colour: by dashes and by what is at the end', () => {
  const looks = Object.values(LINES).map((l) => `${l.dash ?? 'solid'} ${l.end ?? 'none'}`);
  assert.equal(new Set(looks).size, 3);
  assert.equal(new Set(Object.values(LINES).map((l) => l.dash ?? 'solid')).size, 3);
  assert.deepEqual(Object.keys(LINES), ['blocks', 'parent', 'related']);
});

test('AT-3 two lines between the same two beads are apart', () => {
  const l = lay(tree('a b', 'a>b a~b'));
  assert.deepEqual(lines(lay(tree('a b c', 'a>b c~b'))).filter((x) => x.endsWith('cycle')), []);
  const paths = l.lines.filter((x) => x.from === 'a').map((x) => x.path);
  assert.equal(new Set(paths).size, 2);
});

test('AT-4 a bead outside the epic is one layer before what it blocks, and after what it waits for', () => {
  const l = lay(tree('a b !x !y !z', 'a>b x>b b>y a~z'));
  sound(l, ['e', 'a', 'b', 'x', 'y', 'z']);
  assert.deepEqual(['x', 'b', 'y', 'z'].map((id) => at(l, id).layer), [1, 2, 3, 2]);
  assert.ok(!lines(l).some((x) => /^e\^[xyz]/.test(x)));
  // One that only an outside bead blocks still hangs on its epic.
  assert.ok(lines(lay(tree('a !x', 'x>a'))).includes('e^a'));
});

test('AT-5 a cycle draws, and the line that closes it is marked', () => {
  const two = lay(tree('a b', 'a>b b>a'));
  sound(two, ['e', 'a', 'b']);
  assert.deepEqual(lines(two), ['a>b', 'b>a cycle', 'e^a']);
  assert.notEqual(two.lines[0]!.path, two.lines[1]!.path);
  sound(lay(tree('a b c d', 'a>b b>c c>a c>d d>b')), ['e', 'a', 'b', 'c', 'd']);
});

test('AT-5 only a circle of waits is a cycle: an epic that waits for what is under it is not', () => {
  const own = lay(tree('a', 'a>e'));
  sound(own, ['e', 'a']);
  assert.deepEqual(lines(own), ['a>e', 'e^a']);
  const under = lay(tree('s x b', 's^x x>s x>b b>e'));
  sound(under, ['e', 's', 'x', 'b']);
  assert.ok(!under.lines.some((l) => l.cycle || l.label));
  // Two circles with a line from one to the other: it is in neither.
  assert.deepEqual(lines(lay(tree('a b c d', 'a>b b>a b>c c>d d>c'))).filter((x) => x.endsWith('cycle')).length, 2);
});

test('AT-5 two parents, no links at all, and an empty epic', () => {
  sound(lay(tree('a !p', 'p^a')), ['e', 'a', 'p']);
  assert.deepEqual(lines(lay(tree('a !p', 'p^a'))), ['e^a', 'p^a']);
  const none = lay(tree('a b c'));
  sound(none, ['e', 'a', 'b', 'c']);
  assert.deepEqual(lines(none), ['e^a', 'e^b', 'e^c']);
  const empty = lay(tree(''));
  sound(empty, ['e']);
  assert.deepEqual([empty.lines, empty.box, empty.width > 0, empty.height > 0], [[], undefined, true, true]);
});

test('many beads with no links are in one box, with one line from the epic', () => {
  const ids = Array.from({ length: LOOSE_MIN }, (_, i) => `l${i}`);
  const l = lay(tree(`a b ${ids.join(' ')}`, 'a>b'));
  sound(l, ['e', 'a', 'b', ...ids]);
  assert.equal(l.box!.count, LOOSE_MIN);
  assert.deepEqual(lines(l), ['a>b', 'e^', 'e^a']);
  const { box } = l;
  for (const n of l.nodes) {
    const within = n.x >= box!.x && n.y >= box!.y && n.x + n.w <= box!.x + box!.w && n.y + n.h <= box!.y + box!.h;
    assert.equal(within, ids.includes(n.id), n.id);
    if (!within) assert.ok(n.y + n.h <= box!.y || n.x + n.w <= box!.x, `${n.id} is not over the box`);
  }
  assert.equal(lay(tree(ids.slice(1).join(' '))).box, undefined);
});

/** The same numbers every run. */
function rand(seed: number) {
  return () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
}
function randomTree(seed: number, n: number): EpicTree {
  const r = rand(seed);
  const pick = () => `n${Math.floor(r() * n)}`;
  const ids = Array.from({ length: n }, (_, i) => `${r() < 0.15 ? '!' : ''}n${i}`);
  const links = new Set<string>();
  for (let i = 0; i < n * 1.2; i++) {
    const [a, b] = [pick(), pick()];
    if (a !== b) links.add(r() < 0.8 ? `${a}>${b}` : a < b ? `${a}~${b}` : `${b}~${a}`);
  }
  return tree(ids.join(' '), [...links].join(' '));
}

test('AT-5 any mix of links and cycles draws every bead once, over no other, with every line', () => {
  for (let seed = 1; seed <= 40; seed++) {
    const t = randomTree(seed, 2 + seed);
    const l = lay(t);
    sound(l, t.nodes.map((n) => n.card.id));
    assert.equal(l.lines.length + l.leftOut + (l.box ? l.box.count - 1 : 0), t.links.length, `seed ${seed}`);
  }
});

test('the picture does not depend on the order of the beads and links it is given', () => {
  const t = randomTree(7, 30);
  assert.deepEqual(lay({ ...t, nodes: [t.nodes[0]!, ...t.nodes.slice(1).reverse()], links: [...t.links].reverse() }), lay(t));
});

test('AT-6 a hundred beads are laid out at once, and a chain of two thousand does not overflow', () => {
  const t = randomTree(3, 100);
  const from = performance.now();
  lay(t);
  assert.ok(performance.now() - from < 1000);
  const ids = Array.from({ length: 2000 }, (_, i) => `n${i}`);
  const l = lay(tree(ids.join(' '), ids.slice(1).map((id, i) => `n${i}>${id}`).join(' ')));
  assert.equal(at(l, 'n1999').layer, 2000);
});

test('AT-6 thousands of lines past many layers do not overflow or hang', () => {
  const n = 1000;
  const ids = Array.from({ length: n }, (_, i) => `n${i}`);
  const links = ids.slice(1).map((id, i) => `n${i}>${id}`);
  for (const early of [0, 1, 2]) for (let i = early + 2; i < n; i++) links.push(`n${early}>n${i}`);
  const from = performance.now();
  const l = lay(tree(ids.join(' '), links.join(' ')));
  assert.ok(performance.now() - from < 5000, `${Math.round(performance.now() - from)} ms`);
  assert.equal(l.nodes.length, n + 1);
  assert.ok(l.lines.reduce((a, x) => a + x.path.length, 0) < 5_000_000, 'the paths are not too much for a page');
  // Very many in one layer.
  const wide = Array.from({ length: 130_000 }, (_, i) => ({ card: card(`w${i}`) }));
  const all = layoutTree({ id: 'e', nodes: [{ card: card('e', { type: 'epic' }) }, ...wide], links: wide.flatMap(({ card: c }) => [{ kind: 'related' as const, from: 'e', to: c.id }]), marks: new Map() });
  assert.equal(all.nodes.length, 130_001);
  assert.ok(nextBead(all, 'e', 'ArrowRight'));
});

test('AT-7 the arrow keys reach every bead, and left and right follow the layers', () => {
  const l = lay(tree('a b c', 'a>b a>c'));
  assert.equal(nextBead(l, 'e', 'ArrowRight'), 'a');
  assert.ok(['b', 'c'].includes(nextBead(l, 'a', 'ArrowRight')!));
  assert.equal(nextBead(l, 'b', 'ArrowLeft'), 'a');
  assert.equal(nextBead(l, 'a', 'ArrowUp'), undefined);
  assert.equal(nextBead(l, 'c', 'Home'), 'e');
  assert.equal(nextBead(l, 'e', 'x'), undefined);
  for (let seed = 1; seed <= 25; seed++) {
    const t = randomTree(seed, 4 + seed * 2);
    if (seed % 2) for (let i = 0; i < 12; i++) (t.nodes.push({ card: card(`l${i}`) }), t.links.push(link(`e^l${i}`)));
    const all = lay(t);
    const seen = new Set(['e']);
    for (const id of seen) for (const k of ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']) for (const to of [nextBead(all, id, k)]) if (to) seen.add(to);
    assert.equal(seen.size, all.nodes.length, `seed ${seed}`);
  }
});

test('Hide closed takes closed beads out, and what they were linked to says so', () => {
  const t = tree('a! b c! d', 'a>b b>c a~d a>c');
  const v = visibleTree(t, DEFAULT_VIEW);
  assert.deepEqual(v.nodes.map((n) => n.card.id), ['e', 'b', 'd']);
  assert.equal(v.hidden, 2);
  assert.deepEqual([v.marks.get('b'), v.marks.get('d'), v.marks.get('e')], [{ before: 1, after: 1, related: 0 }, { before: 0, after: 0, related: 1 }, undefined]);
  assert.equal(hiddenText(v.marks.get('b')), 'Hidden, closed: 1 before, 1 after');
  assert.equal(hiddenText(v.marks.get('d')), 'Hidden, closed: 1 related');
  assert.equal(hiddenText(undefined), undefined);
  assert.ok(at(layoutTree(v), 'b').h > at(layoutTree(v), 'e').h, 'there is room for the line');
  // Asked for by the filter, or with the epic itself closed, they are there.
  assert.equal(visibleTree(t, { ...DEFAULT_VIEW, stage: ['done'] }).hidden, 0);
  assert.equal(visibleTree({ ...t, nodes: [{ card: card('e', { type: 'epic', status: 'closed', stage: 'done' }) }, ...t.nodes.slice(1)] }, DEFAULT_VIEW).nodes[0]!.card.id, 'e');
});

test('what is not in the picture is said in words', () => {
  assert.deepEqual(treeNotes({ hidden: 0, pale: 0, leftOut: 0, lost: 0, gates: 0 }), []);
  assert.deepEqual(treeNotes({ hidden: 1, pale: 1, leftOut: 1, lost: 1, gates: 1 }), [
    '1 closed bead is hidden.',
    '1 bead does not match the filters and is pale.',
    '1 bead has no parent line: it comes after another one in the epic.',
    '1 link is not drawn: it leads to a bead that is gone, or to itself.',
    '1 waits-for link is not drawn: it waits for the beads under another one.',
  ]);
  assert.deepEqual(treeNotes({ hidden: 2, pale: 3, leftOut: 4, lost: 5, gates: 6 }), [
    '2 closed beads are hidden.',
    '3 beads do not match the filters and are pale.',
    '4 beads have no parent line: they come after another one in the epic.',
    '5 links are not drawn: they lead to a bead that is gone, or to itself.',
    '6 waits-for links are not drawn: they wait for the beads under another one.',
  ]);
});

test('AT-7 the name of a bead says what the picture shows', () => {
  const v = visibleTree(tree('a b !x', 'a>b x>b b~x'), DEFAULT_VIEW);
  const name = (id: string, pale = false) => beadName(v.nodes.find((n) => n.card.id === id)!, v, pale);
  assert.equal(name('b'), 'b Title of b, Task, Backlog. Waits for a, x. Related to x. Under e.');
  assert.equal(name('x', true), 'x Title of x, Task, Backlog, Outside the epic. Holds up b. Related to b. Does not match the filters.');
  assert.equal(name('e'), 'e Title of e, Epic, Open.');
  assert.equal(beadName(v.nodes[1]!, v, false, true), 'a Title of a, Task, Backlog. Holds up b. Under e. In a cycle.');
  const sub = (all: number, rest: number) => underText({ under: { all, rest } });
  assert.deepEqual([sub(3, 3), sub(3, 1), sub(3, 0), sub(0, 0)], ['3 under it', '1 more under it', undefined, '0 under it']);
});

test('AT-6 the first view is readable, the whole view has all, and a bead out of view is brought in', () => {
  // With only the top of the picture on the screen, the first view starts there.
  const tall = lay(tree('a b c'));
  assert.ok(treeView(tall, 1200, 900).y > treeView(tall, 1200, 900, 340).y);
  assert.ok(treeView(tall, 1200, 900, 100).y >= 0, 'and nothing is cut off over it');
  const small = lay(tree('a b', 'a>b'));
  const first = treeView(small, 1200, 600);
  assert.ok(first.zoom <= 1 && first.zoom >= READABLE);
  assert.ok(first.x >= 0 && first.x + small.width * first.zoom <= 1200);
  const big = lay(randomTree(3, 100));
  const start = treeView(big, 900, 400);
  assert.equal(start.zoom, READABLE);
  const root = at(big, 'e');
  assert.ok(root.x * start.zoom + start.x >= 0 && root.y * start.zoom + start.y >= 0 && (root.y + root.h) * start.zoom + start.y <= 400, 'the epic is in the first view');
  const whole = wholeView(big, 900, 400);
  assert.ok(whole.x >= 0 && whole.y >= 0 && whole.x + big.width * whole.zoom <= 900 && whole.y + big.height * whole.zoom <= 400);
  const far = big.nodes.reduce((a, b) => (b.x > a.x ? b : a));
  const moved = reveal(far, start, 900, 400)!;
  assert.equal(moved.zoom, READABLE);
  assert.ok((far.x + NODE_W) * moved.zoom + moved.x <= 900 && far.x * moved.zoom + moved.x >= 0);
  assert.equal(reveal(far, moved, 900, 400), undefined, 'one in view stays where it is');
  assert.equal(reveal(far, whole, 900, 400, READABLE)!.zoom, READABLE, 'by the keyboard it is also made readable');
});
