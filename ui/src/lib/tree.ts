// The tree of an epic: which beads are drawn, where each one and each line goes, and what is said about the rest. Pure,
// with no packages. A layered layout, as Sugiyama's: lines that close a cycle are set aside, each bead goes one layer
// right of the last one it waits for, a line that passes a layer keeps a place in it, and the beads of a layer are put
// near those they are linked to.
import type { EpicTree, TreeLink, TreeLinkKind, TreeNode } from '../../../src/cockpit/epic-tree.ts';
import { isContainerType } from '../../../src/core/facts.ts';
import { compareIds } from '../../../src/core/order.ts';
import { hiddenAsClosed, type ViewState } from './filter.ts';
import { stageLabel } from './format.ts';
import { statusName, typeName } from '../../../src/core/names.ts';

/** How an open epic shows its beads. */
export const EPIC_SHOWS = ['list', 'tree'] as const;
export type EpicShow = (typeof EPIC_SHOWS)[number];
export const EPIC_SHOW_KEY = 'cockpit.epics.show';
export const EPIC_SHOW_LABELS: Record<EpicShow, string> = { list: 'List', tree: 'Tree' };

/**
 * The look of each kind of line: a dash and an end of its own, so they differ without their colour.
 * test/theme-contrast.test.ts checks the colours.
 */
export const LINES: Record<TreeLinkKind, { colour: string; width: number; dash?: string; end?: 'arrow' | 'dot'; says: string }> = {
  blocks: { colour: '--destructive', width: 2, end: 'arrow', says: 'Holds up. The arrow points to the bead that waits' },
  parent: { colour: '--muted-foreground', width: 1.5, dash: '1.5 4', end: 'dot', says: 'Parent' },
  related: { colour: '--info', width: 2, dash: '8 5', says: 'Related' },
};

/* ---------- which beads ---------- */

/** How many closed beads that a bead is linked to are hidden. */
export type HiddenLinks = { before: number; after: number; related: number };
export type VisibleTree = { id: string; nodes: TreeNode[]; links: TreeLink[]; /** Closed beads that are not drawn. */ hidden: number; marks: Map<string, HiddenLinks> };

/** The tree without the beads that Hide closed takes out. What one of them was linked to gets a mark. The epic stays. */
export function visibleTree(tree: EpicTree, view: ViewState): VisibleTree {
  const nodes = tree.nodes.filter((n) => n.card.id === tree.id || !hiddenAsClosed(n.card, view));
  const shown = new Set(nodes.map((n) => n.card.id));
  const marks = new Map<string, HiddenLinks>();
  const mark = (id: string, what: keyof HiddenLinks) => {
    const m = marks.get(id) ?? { before: 0, after: 0, related: 0 };
    m[what]++;
    marks.set(id, m);
  };
  const links = tree.links.filter(({ kind, from, to }) => {
    if (shown.has(from) && shown.has(to)) return true;
    // A hidden child or parent is in the count of the hidden beads.
    if (kind !== 'parent' && shown.has(to)) mark(to, kind === 'blocks' ? 'before' : 'related');
    if (kind !== 'parent' && shown.has(from)) mark(from, kind === 'blocks' ? 'after' : 'related');
    return false;
  });
  return { id: tree.id, nodes, links, hidden: tree.nodes.length - nodes.length, marks };
}

export function hiddenText(m: HiddenLinks | undefined): string | undefined {
  if (!m) return undefined;
  return `Hidden, closed: ${(['before', 'after', 'related'] as const).filter((k) => m[k]).map((k) => `${m[k]} ${k}`).join(', ')}`;
}

/* ---------- where they go ---------- */

export const NODE_W = 232;
const NODE_H = 92;
/** One more line, for `hiddenText`. */
const MARK_H = 18;
const GAP_X = 72;
const GAP_Y = 16;
/** The place a line keeps in a layer it passes, and the gap between two such lines. */
const LANE_H = 4;
const LANE_GAP = 8;
/** So many places for all lines together. The longest lines past that go straight, behind the beads. */
const MAX_LANES = 10_000;
/** From this many on, beads with no link but to their epic are in one box, not a line each. */
export const LOOSE_MIN = 7;
const BOX_PAD = 12;
const BOX_HEAD = 32;

export type Rect = { x: number; y: number; w: number; h: number };
export type PlacedBead = Rect & { id: string; layer: number; /** In the box of beads with no other links. */ loose?: true };
/** `to` is empty for the line to the box. `cycle`: it closes a circle of beads that wait for each other. It then runs from right to left. */
export type PlacedLine = { id: string; kind: TreeLinkKind; from: string; to: string; path: string; cycle?: true; /** Where the word "cycle" goes. */ label?: { x: number; y: number } };
export type TreeLayout = {
  nodes: PlacedBead[];
  lines: PlacedLine[];
  box?: Rect & { count: number };
  width: number;
  height: number;
  /** Beads whose parent line is not drawn, since they come after another bead of the epic. */
  leftOut: number;
};

/** What has a place in a layer: a bead, or a line on its way. `y` is its middle. */
type Item = { id?: string; h: number; y: number; left: Item[]; right: Item[] };

const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
// Not Math.min(...xs): the arguments of a call have a limit, and there can be hundreds of thousands of places.
const least = (xs: readonly number[]): number => xs.reduce((a, b) => Math.min(a, b), Infinity);
const most = (xs: readonly number[]): number => xs.reduce((a, b) => Math.max(a, b), -Infinity);
const mean = (xs: readonly number[]): number => xs.reduce((a, b) => a + b, 0) / xs.length;
const push = <K, V>(m: Map<K, V[]>, k: K, v: V) => void (m.get(k)?.push(v) ?? m.set(k, [v]));

/**
 * A walk from the epic and then from each bead not yet seen. `closing`: the links, by index, that lead back into the way
 * there. `done`: the beads, each after all it leads to. No recursion: a chain can be long.
 */
function walk(ids: readonly string[], order: readonly TreeLink[]): { closing: Set<number>; done: string[] } {
  const out = new Map<string, number[]>();
  order.forEach((l, i) => push(out, l.from, i));
  const state = new Map<string, 'open' | 'done'>();
  const closing = new Set<number>();
  const done: string[] = [];
  for (const start of ids) {
    if (state.has(start)) continue;
    state.set(start, 'open');
    const path = [{ id: start, next: 0 }];
    while (path.length) {
      const top = path.at(-1)!;
      const i = out.get(top.id)?.[top.next++];
      if (i === undefined) {
        state.set(top.id, 'done');
        done.push(top.id);
        path.pop();
        continue;
      }
      const to = order[i]!.to;
      if (state.get(to) === 'open') closing.add(i);
      else if (!state.has(to)) {
        state.set(to, 'open');
        path.push({ id: to, next: 0 });
      }
    }
  }
  return { closing, done };
}

/** For each bead a name of its circle: two that wait for each other, by whatever way, have the same (Kosaraju). */
function circlesOf(ids: readonly string[], blocks: readonly TreeLink[]): Map<string, string> {
  const into = new Map<string, string[]>();
  for (const l of blocks) push(into, l.to, l.from);
  const circle = new Map<string, string>();
  for (const start of walk(ids, blocks).done.reverse()) {
    if (circle.has(start)) continue;
    circle.set(start, start);
    const found = [start];
    for (const id of found) {
      for (const from of into.get(id) ?? []) {
        if (circle.has(from)) continue;
        circle.set(from, start);
        found.push(from);
      }
    }
  }
  return circle;
}

/** The layer of each bead: one more than the highest it comes after. */
function layersOf(ids: readonly string[], order: readonly TreeLink[]): Map<string, number> {
  const out = new Map<string, string[]>();
  const waits = new Map(ids.map((id) => [id, 0]));
  for (const l of order) {
    push(out, l.from, l.to);
    waits.set(l.to, waits.get(l.to)! + 1);
  }
  const layer = new Map(ids.map((id) => [id, 0]));
  const ready = ids.filter((id) => !waits.get(id));
  for (const id of ready) {
    for (const to of out.get(id) ?? []) {
      layer.set(to, Math.max(layer.get(to)!, layer.get(id)! + 1));
      waits.set(to, waits.get(to)! - 1);
      if (!waits.get(to)) ready.push(to);
    }
  }
  return layer;
}

/** Puts the items of a layer as near as they can be to where each wants to be, in their order and not over each other. */
function settle(items: readonly Item[], wants: readonly number[]): void {
  // With the room each needs taken off, the places must only not go down: neighbours that would are put together at their mean.
  const offset: number[] = [];
  items.forEach((it, i) => {
    const before = items[i - 1];
    offset.push(before ? offset[i - 1]! + (before.h + it.h) / 2 + (before.id || it.id ? GAP_Y : LANE_GAP) : 0);
  });
  const groups: { sum: number; n: number }[] = [];
  wants.forEach((w, i) => {
    let g = { sum: w - offset[i]!, n: 1 };
    while (groups.length && groups.at(-1)!.sum / groups.at(-1)!.n > g.sum / g.n) {
      const last = groups.pop()!;
      g = { sum: last.sum + g.sum, n: last.n + g.n };
    }
    groups.push(g);
  });
  let i = 0;
  for (const g of groups) for (let k = 0; k < g.n; k++, i++) items[i]!.y = g.sum / g.n + offset[i]!;
}

const n1 = (x: number): number => Math.round(x * 10) / 10;

export function layoutTree(tree: Pick<VisibleTree, 'id' | 'nodes' | 'links' | 'marks'>): TreeLayout {
  const root = tree.id;
  const ids = tree.nodes.map((n) => n.card.id).sort((a, b) => Number(b === root) - Number(a === root) || compareIds(a, b));
  const outside = new Set(tree.nodes.filter((n) => n.outside).map((n) => n.card.id));
  const links = [...tree.links].sort((a, b) => byText(a.kind, b.kind) || compareIds(a.from, b.from) || compareIds(a.to, b.to));
  const heightOf = (id: string) => NODE_H + (tree.marks.has(id) ? MARK_H : 0);

  // Beads that hang on the epic and on nothing else.
  const ends = new Map<string, number>();
  for (const l of links) for (const id of [l.from, l.to]) ends.set(id, (ends.get(id) ?? 0) + 1);
  const hangs = new Set(links.filter((l) => l.kind === 'parent' && l.from === root).map((l) => l.to));
  const alone = ids.filter((id) => id !== root && hangs.has(id) && ends.get(id) === 1);
  const loose = new Set(alone.length >= LOOSE_MIN ? alone : []);
  const main = ids.filter((id) => !loose.has(id));

  // Layers.
  const order = links.filter((l) => l.kind !== 'related' && !loose.has(l.to));
  const { closing } = walk(main, order);
  const forward = order.filter((_, i) => !closing.has(i));
  // A line set aside need not be of a circle of waits: an epic can wait for one under it.
  const circle = circlesOf(main, order.filter((l) => l.kind === 'blocks'));
  const cycles = new Set(order.filter((l, i) => closing.has(i) && l.kind === 'blocks' && circle.get(l.from) === circle.get(l.to)));
  const layer = layersOf(main, forward);
  const after = new Set(forward.map((l) => l.to));
  const ordered = new Set(forward.flatMap((l) => [l.from, l.to]));
  const later = new Map<string, string[]>();
  for (const l of forward) push(later, l.from, l.to);
  const alike = new Map<string, string[]>();
  for (const l of links) if (l.kind === 'related') (push(alike, l.from, l.to), push(alike, l.to, l.from));
  // A bead that waits for nothing here stands just before the first that waits for it, not far left.
  for (const id of main) {
    if (id === root || after.has(id)) continue;
    const next = (later.get(id) ?? []).map((x) => layer.get(x)!);
    if (next.length) layer.set(id, least(next) - 1);
  }
  // One that is only related to others stands beside them.
  for (const id of main) {
    if (id === root || ordered.has(id)) continue;
    const near = (alike.get(id) ?? []).filter((x) => ordered.has(x) || x === root);
    layer.set(id, near.length ? least(near.map((x) => layer.get(x)!)) + 1 : 1);
  }

  // A bead that comes after another one of the epic hangs on that one.
  const led = new Set(forward.filter((l) => l.kind === 'blocks' && l.from !== root && !outside.has(l.from)).map((l) => l.to));
  const drawn = links.filter((l) => !loose.has(l.to) && !(l.kind === 'parent' && l.from === root && led.has(l.to)));
  const leftOut = links.length - drawn.length - loose.size;

  // Items, and for each line the ones it passes, from left to right.
  const items = new Map<string, Item>(main.map((id) => [id, { id, h: heightOf(id), y: 0, left: [], right: [] }]));
  const columns: Item[][] = [];
  const put = (n: number, it: Item) => void (columns[n] ??= []).push(it);
  for (const id of main) put(layer.get(id)!, items.get(id)!);
  for (let i = 0; i < columns.length; i++) columns[i] ??= [];
  const passes = (l: TreeLink) => Math.max(0, Math.abs(layer.get(l.from)! - layer.get(l.to)!) - 1);
  let lanes = 0;
  const straight = new Set([...drawn].sort((a, b) => passes(a) - passes(b)).filter((l) => (lanes += passes(l)) > MAX_LANES));
  const routes = drawn.map((l) => {
    const back = layer.get(l.from)! > layer.get(l.to)!;
    const [a, b] = back ? [l.to, l.from] : [l.from, l.to];
    const route = [items.get(a)!];
    for (let n = layer.get(a)! + 1; n < layer.get(b)! && !straight.has(l); n++) {
      const lane: Item = { h: LANE_H, y: 0, left: [], right: [] };
      put(n, lane);
      route.push(lane);
    }
    route.push(items.get(b)!);
    if (layer.get(a) !== layer.get(b)) {
      route.slice(1).forEach((it, i) => {
        it.left.push(route[i]!);
        route[i]!.right.push(it);
      });
    }
    return { link: l, back, cycle: cycles.has(l), arc: layer.get(a) === layer.get(b), route };
  });

  // Sweeps from left to right and back: each item goes to the middle of those it is linked to on the side just done.
  // The last ones keep the order and only straighten the lines.
  for (const c of columns) settle(c, c.map(() => 0));
  const want = (it: Item, near: readonly Item[]) => (near.length ? mean(near.map((x) => x.y)) : it.y);
  for (let sweep = 0; sweep < 16; sweep++) {
    const right = sweep % 2 === 1;
    for (const n of columns.keys()) {
      const at = right ? columns.length - 1 - n : n;
      const c = columns[at]!;
      const wants = c.map((it) => ({ it, y: want(it, sweep >= 14 ? [...it.left, ...it.right] : right ? it.right : it.left) }));
      if (sweep < 12) wants.sort((a, b) => a.y - b.y);
      columns[at] = wants.map((w) => w.it);
      settle(columns[at], wants.map((w) => w.y));
    }
  }
  const top = least(columns.flat().map((it) => it.y - it.h / 2));
  for (const it of columns.flat()) it.y -= top;

  const nodes: PlacedBead[] = main.map((id) => {
    const { y, h } = items.get(id)!;
    const n = layer.get(id)!;
    return { id, layer: n, x: n * (NODE_W + GAP_X), y: n1(y - h / 2), w: NODE_W, h };
  });
  let height = most(nodes.map((n) => n.y + n.h));
  let width = most(nodes.map((n) => n.x + n.w));

  let box: TreeLayout['box'];
  if (loose.size) {
    const x = NODE_W + GAP_X;
    const y = main.length > 1 ? height + GAP_Y * 2 : 0;
    // About twice as wide as high, and at least as wide as what is over it.
    const across = Math.min(loose.size, Math.max(Math.ceil(Math.sqrt(loose.size * 0.8)), Math.floor((width - x) / (NODE_W + GAP_Y))));
    let under = y + BOX_HEAD;
    const row = [...loose];
    while (row.length) {
      const now = row.splice(0, across);
      now.forEach((id, i) => nodes.push({ id, layer: 1, loose: true, x: x + BOX_PAD + i * (NODE_W + GAP_Y), y: under, w: NODE_W, h: heightOf(id) }));
      under += most(now.map(heightOf)) + GAP_Y;
    }
    box = { x, y, w: across * (NODE_W + GAP_Y) - GAP_Y + 2 * BOX_PAD, h: under - GAP_Y + BOX_PAD - y, count: loose.size };
    if (main.length === 1) nodes[0]!.y = n1(Math.max(0, Math.min(box.h - nodes[0]!.h, box.h / 2 - nodes[0]!.h / 2)));
    height = Math.max(height, box.y + box.h);
    width = Math.max(width, box.x + box.w);
  }

  const placed = new Map(nodes.map((n) => [n.id, n]));
  const lines = linesOf(routes, placed, box && { root: placed.get(root)!, box });
  // The order a screen reader meets them in.
  nodes.sort((a, b) => Number(b.id === root) - Number(a.id === root) || Number(a.loose ?? false) - Number(b.loose ?? false) || a.layer - b.layer || a.y - b.y || a.x - b.x);
  // An arc beside the last layer needs room too.
  return { nodes, lines, ...(box ? { box } : {}), width: width + (routes.some((r) => r.arc) ? GAP_X : 0), height, leftOut };
}

/** `arc`: both ends are in one layer, so the line goes out and comes back on their right. */
type Route = { link: TreeLink; back: boolean; cycle: boolean; arc: boolean; route: Item[] };

/** The path of each line. The lines on one side of a bead are spread over it, in the order of where they go. */
function linesOf(routes: readonly Route[], placed: ReadonlyMap<string, PlacedBead>, toBox?: { root: PlacedBead; box: Rect }): PlacedLine[] {
  type End = { towards: number; y: number };
  const sides = new Map<string, End[]>();
  const end = (id: string, side: 'left' | 'right', towards: number): End => {
    const e = { towards, y: 0 };
    push(sides, `${side} ${id}`, e);
    return e;
  };
  const all = routes.map((r) => {
    const [a, b] = [r.route[0]!, r.route.at(-1)!];
    return { ...r, out: end(a.id!, 'right', r.route[1]!.y), in: end(b.id!, r.arc ? 'right' : 'left', r.route.at(-2)!.y) };
  });
  const boxOut = toBox && end(toBox.root.id, 'right', toBox.box.y + toBox.box.h);
  for (const [key, list] of sides) {
    const at = placed.get(key.slice(key.indexOf(' ') + 1))!;
    list.sort((a, b) => a.towards - b.towards);
    list.forEach((e, i) => (e.y = n1(at.y + (at.h * (i + 1)) / (list.length + 1))));
  }
  /** A curve that leaves and arrives level. */
  const curve = (x0: number, y0: number, x1: number, y1: number) => `C${n1((x0 + x1) / 2)} ${y0} ${n1((x0 + x1) / 2)} ${y1} ${n1(x1)} ${y1}`;
  /** Room for the arrow or the dot, so its tip and not the line touches the bead. */
  const gap = (kind: TreeLinkKind) => (LINES[kind].end === 'arrow' ? 8 : LINES[kind].end === 'dot' ? 4 : 0);
  const lines = all.map(({ link, back, cycle, route, arc, out, in: to }): PlacedLine => {
    const [a, b] = [placed.get(route[0]!.id!)!, placed.get(route.at(-1)!.id!)!];
    const id = `${link.kind} ${link.from} ${link.to}`;
    const base = { id, kind: link.kind, from: link.from, to: link.to };
    if (arc) {
      const x = a.x + a.w;
      const out2 = n1(x + Math.min(GAP_X - 24, 24 + Math.abs(out.y - to.y) / 12));
      return { ...base, path: `M${x} ${out.y}C${out2} ${out.y} ${out2} ${to.y} ${x} ${to.y}` };
    }
    const x0 = a.x + a.w + (back ? gap(link.kind) : 0);
    const x1 = b.x - (back ? 0 : gap(link.kind));
    // Each lane is two points, so the pieces are a curve, a level line, a curve, and so on.
    const lanes = route.slice(1, -1).flatMap((lane, i): [number, number][] => {
      const from = a.x + (i + 1) * (NODE_W + GAP_X);
      return [[from, n1(lane.y)], [from + NODE_W, n1(lane.y)]];
    });
    const points: [number, number][] = [[x0, out.y], ...lanes, [x1, to.y]];
    // The arrow is at the end of the path, and that is the bead that waits.
    if (back) points.reverse();
    const path = points.map(([x, y], i) => (i === 0 ? `M${n1(x)} ${y}` : i % 2 ? curve(...points[i - 1]!, x, y) : `H${n1(x)}`)).join('');
    if (!cycle) return { ...base, path };
    const next = route.length > 2 ? n1(route[1]!.y) : to.y;
    return { ...base, path, cycle: true, label: { x: a.x + a.w + GAP_X / 2, y: n1((out.y + next) / 2) } };
  });
  if (toBox && boxOut) {
    const x0 = toBox.root.x + toBox.root.w;
    lines.push({ id: `parent ${toBox.root.id}`, kind: 'parent', from: toBox.root.id, to: '', path: `M${x0} ${boxOut.y}${curve(x0, boxOut.y, toBox.box.x - gap('parent'), n1(toBox.box.y + BOX_HEAD / 2))}` });
  }
  return lines;
}

/* ---------- moving about ---------- */

const mid = (r: Rect): number => r.y + r.h / 2;
function nearest(list: readonly PlacedBead[], y: number): PlacedBead | undefined {
  return list.reduce<PlacedBead | undefined>((best, n) => (best && Math.abs(mid(best) - y) <= Math.abs(mid(n) - y) ? best : n), undefined);
}

/**
 * The bead a key goes to. Left and right go to the next column: to a bead with a line to this one if there is one, else
 * to the nearest. Up and down stay in the column, and go between the layers and the box under them. Home is the epic.
 */
export function nextBead(l: TreeLayout, id: string, key: string): string | undefined {
  const now = l.nodes.find((n) => n.id === id);
  if (!now) return undefined;
  if (key === 'Home') return l.nodes[0]!.id;
  const group = l.nodes.filter((n) => n.loose === now.loose);
  const other = l.nodes.filter((n) => n.loose !== now.loose && n.id !== l.nodes[0]!.id);
  const side = key === 'ArrowRight' ? 1 : key === 'ArrowLeft' ? -1 : 0;
  if (side) {
    const beyond = group.filter((n) => (n.x - now.x) * side > 0);
    const x = side > 0 ? least(beyond.map((n) => n.x)) : most(beyond.map((n) => n.x));
    const column = beyond.filter((n) => n.x === x);
    const ends = new Set(l.lines.flatMap((e) => (e.from === id ? [e.to] : e.to === id ? [e.from] : [])));
    const linked = column.filter((n) => ends.has(n.id));
    const to = nearest(linked, mid(now)) ?? nearest(column, mid(now));
    if (to) return to.id;
    // From the epic with nothing else right of it to the box, and from the box back to the epic.
    return side < 0 ? (now.loose ? l.nodes[0]!.id : undefined) : now.loose ? undefined : other[0]?.id;
  }
  const way = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0;
  if (!way) return undefined;
  const to = nearest(group.filter((n) => n.x === now.x && (n.y - now.y) * way > 0), mid(now));
  if (to) return to.id;
  if ((way > 0) === !!now.loose) return undefined;
  // Over the edge of the box: to the bead of the other part that is nearest from side to side, in its nearest row.
  const over = [...other].sort((a, b) => Math.abs(a.x - now.x) - Math.abs(b.x - now.x) || (a.y - b.y) * way);
  return over[0]?.id;
}

/* ---------- what is in view ---------- */

export type TreeViewport = { x: number; y: number; zoom: number };
/** The least zoom at which a title can be read. */
export const READABLE = 0.75;
export const ZOOM = { min: 0.02, max: 2 } as const;
const PAD = 16;

/** All of it, in the middle. Never larger than life. */
export function wholeView(l: Pick<TreeLayout, 'width' | 'height'>, w: number, h: number): TreeViewport {
  const zoom = Math.max(ZOOM.min, Math.min(1, (w - 2 * PAD) / l.width, (h - 2 * PAD) / l.height));
  return { zoom, x: (w - l.width * zoom) / 2, y: (h - l.height * zoom) / 2 };
}

/**
 * The first view: all of it if that can be read, else its left end, with the epic in the middle. `seen`: how much of the
 * height is on the screen, from the top. What is there is in that part if it fits, and starts at the top if not.
 */
export function treeView(l: TreeLayout, w: number, h: number, seen = h): TreeViewport {
  const whole = wholeView(l, w, h);
  const zoom = Math.max(whole.zoom, READABLE);
  const middle = Math.max(PAD, (seen - l.height * zoom) / 2);
  if (whole.zoom >= READABLE) return { ...whole, y: Math.min(whole.y, middle) };
  const fits = l.height * zoom <= h - 2 * PAD;
  return { zoom, x: PAD, y: fits ? middle : Math.min(PAD, seen / 2 - mid(l.nodes[0]!) * READABLE) };
}

/** The view moved by as little as brings the bead into it; undefined when it is in it. `least`: zoom in to this first. */
export function reveal(n: Rect, v: TreeViewport, w: number, h: number, least = 0): TreeViewport | undefined {
  const zoom = Math.max(v.zoom, least);
  // Zoomed about the bead's middle, which stays where it is.
  const x = v.x + (n.x + n.w / 2) * (v.zoom - zoom);
  const y = v.y + mid(n) * (v.zoom - zoom);
  const shift = (from: number, size: number, room: number) => (from < PAD || size > room - 2 * PAD ? PAD - from : Math.min(0, room - PAD - from - size));
  const dx = shift(n.x * zoom + x, n.w * zoom, w);
  const dy = shift(n.y * zoom + y, n.h * zoom, h);
  return zoom === v.zoom && Math.abs(dx) < 1 && Math.abs(dy) < 1 ? undefined : { x: x + dx, y: y + dy, zoom };
}

/* ---------- in words ---------- */

const count = (n: number, one: string, many: string): string[] => (n === 0 ? [] : [`${n} ${n === 1 ? one : many}`]);

/** What the picture leaves out or changes, a sentence each. */
export function treeNotes(n: { hidden: number; pale: number; leftOut: number; lost: number; gates: number }): string[] {
  return [
    ...count(n.hidden, 'closed bead is hidden.', 'closed beads are hidden.'),
    ...count(n.pale, 'bead does not match the filters and is pale.', 'beads do not match the filters and are pale.'),
    ...count(n.leftOut, 'bead has no parent line: it comes after another one in the epic.', 'beads have no parent line: they come after another one in the epic.'),
    ...count(n.lost, 'link is not drawn: it leads to a bead that is gone, or to itself.', 'links are not drawn: they lead to a bead that is gone, or to itself.'),
    ...count(n.gates, 'waits-for link is not drawn: it waits for the beads under another one.', 'waits-for links are not drawn: they wait for the beads under another one.'),
  ];
}

/** The stage of a bead. A stage says nothing about an epic or a milestone, so those are open or closed. */
export const stageText = ({ card }: TreeNode): string => (isContainerType(card.type) ? statusName(card.status === 'closed' ? 'closed' : 'open') : stageLabel(card.stage));
/** How many beads are under it. Those that are drawn are not counted again. */
export function underText({ under }: Pick<TreeNode, 'under'>): string | undefined {
  if (!under || (under.all > 0 && under.rest === 0)) return undefined;
  return under.rest === under.all ? `${under.all} under it` : `${under.rest} more under it`;
}

/** The bead for a screen reader: what is on it and, in words, its lines, which are hidden from one. Also the parent lines that are left out. */
export function beadName(n: TreeNode, tree: Pick<VisibleTree, 'links' | 'marks'>, pale: boolean, cycle = false): string {
  const { id, title, type } = n.card;
  const list = (say: string, xs: string[]) => (xs.length ? [`${say} ${xs.sort(compareIds).join(', ')}`] : []);
  const blocks = tree.links.filter((l) => l.kind === 'blocks');
  return [
    [`${id} ${title}`, typeName(type), stageText(n), ...(n.outside ? ['Outside the epic'] : []), ...(underText(n) ? [underText(n)] : [])].join(', '),
    ...list('Waits for', blocks.filter((l) => l.to === id).map((l) => l.from)),
    ...list('Holds up', blocks.filter((l) => l.from === id).map((l) => l.to)),
    ...list('Related to', tree.links.flatMap((l) => (l.kind !== 'related' ? [] : l.from === id ? [l.to] : l.to === id ? [l.from] : []))),
    ...list('Under', tree.links.filter((l) => l.kind === 'parent' && l.to === id).map((l) => l.from)),
    ...(cycle ? ['In a cycle'] : []),
    ...(tree.marks.has(id) ? [hiddenText(tree.marks.get(id))] : []),
    ...(pale ? ['Does not match the filters'] : []),
  ].join('. ') + '.';
}
