/**
 * The sizes of the panes that can be dragged: the bead drawer's height, the chat's width (its height where it sits
 * under the page) and the Edit sheet's width. All in CSS pixels. `room` is what the pane shares with the page.
 */
type Pane = {
  /** The `localStorage` key of the size the user chose. */
  key: string;
  /** The way the edge moves: `y` up and down, `x` left and right. Each pane is below or to the right of its edge. */
  axis: 'x' | 'y';
  /** The accessible name of the edge. */
  name: string;
  least: number;
  /** What stays for the page. */
  rest: (room: number) => number;
  /** The size when none was chosen. */
  normal: (room: number) => number;
};

export const EDGES = {
  drawer: { key: 'cockpit.drawer.height', axis: 'y', name: 'Height of the bead drawer', least: 200, rest: () => 150, normal: (h) => h - Math.max(200, h * 0.4) },
  // With the sidebar pinned there can be under 640 px for both: the page then gives way too.
  chat: { key: 'cockpit.chat.width', axis: 'x', name: 'Width of the chat', least: 280, rest: (w) => Math.min(480, Math.max(280, w * 0.44)), normal: (w) => Math.min(Math.max(360, w * 0.42), 760) },
  // In the drawer's place, so at the drawer's height. `rest` has room for the bar of a folded drawer.
  chatStacked: { key: 'cockpit.drawer.height', axis: 'y', name: 'Height of the chat', least: 200, rest: () => 190, normal: (h) => h * 0.6 },
  edit: { key: 'cockpit.edit.width', axis: 'x', name: 'Width of the edit form', least: 360, rest: () => 48, normal: (w) => Math.min(640, w * 0.75) },
} satisfies Record<string, Pane>;

export type Edge = keyof typeof EDGES;

/** How far an arrow key moves an edge. */
const STEP = 24;

/** In a window too small for both, the pane keeps its least size and the page gets what is left. */
export function limits(edge: Edge, room: number): { least: number; most: number } {
  const p: Pane = EDGES[edge];
  const least = Math.min(p.least, Math.max(0, room));
  return { least, most: Math.max(least, Math.round(room - p.rest(room))) };
}

/** The size to show: the chosen one, else the normal one, as far as it fits. The chosen one itself is not changed. */
export function fit(edge: Edge, chosen: number | undefined, room: number): number {
  const { least, most } = limits(edge, room);
  return Math.round(Math.min(Math.max(chosen ?? EDGES[edge].normal(room), least), most));
}

/** A stored value that is not a whole number of pixels means none was chosen. */
export function parseSize(raw: string | null): number | undefined {
  return raw !== null && /^[1-9]\d{0,4}$/.test(raw) ? Number(raw) : undefined;
}

/** The size after the edge moved by `delta` (right or down is positive). */
export function dragSize(edge: Edge, from: number, delta: number, room: number): number {
  return fit(edge, from - delta, room);
}

/** The size after a key on the edge, or undefined when the key is not for it. */
export function keySize(edge: Edge, key: string, size: number, room: number): number | undefined {
  const [grow, shrink] = EDGES[edge].axis === 'y' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
  if (key === grow) return fit(edge, size + STEP, room);
  if (key === shrink) return fit(edge, size - STEP, room);
  if (key === 'Home') return limits(edge, room).least;
  if (key === 'End') return limits(edge, room).most;
  return undefined;
}
