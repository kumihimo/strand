// What the tree of an epic shows: its beads, those they are linked to, and the links. Pure; the model gives it one
// `bd list` in memory. Where each part is drawn is ui/src/lib/tree.ts.
import type { ListedBead } from '../core/bd.ts';
import { byPriorityThenId } from '../core/order.ts';
import type { BeadCard } from './model.ts';

export type TreeLinkKind = 'blocks' | 'parent' | 'related';
/** `from` must come before `to`: the blocker, or the parent. A related link has no order and is there once. */
export type TreeLink = { kind: TreeLinkKind; from: string; to: string };
export type TreeNode = {
  card: BeadCard;
  /** Not under the epic, at any depth. It is here because it is linked to a bead that is. */
  outside?: true;
  /** Another epic, or a bead with beads of its own: how many are right under it, and how many of those are not drawn. */
  under?: { all: number; rest: number };
};
/**
 * The epic is the first node. `lost`: links of its beads that lead to themselves or to a bead that is no more. `gates`:
 * those of the kind waits-for, which wait for the beads under another one and not for that one.
 */
export type EpicTree = { id: string; nodes: TreeNode[]; links: TreeLink[]; lost: number; gates: number };

export function epicTree(
  id: string,
  beads: ReadonlyMap<string, ListedBead>,
  cards: ReadonlyMap<string, BeadCard>,
  children: ReadonlyMap<string, readonly string[]>,
): EpicTree | undefined {
  if (beads.get(id)?.issue_type !== 'epic') return undefined;
  // Every bead under it, however deep. Beads can be under each other in a loop.
  const inside = new Set([id]);
  for (const x of inside) for (const c of children.get(x) ?? []) inside.add(c);
  const links = new Map<string, TreeLink>();
  const odd: { ends: [string, string]; what: 'lost' | 'gates' }[] = [];
  const add = (kind: TreeLinkKind, from: string, to: string) => {
    if (from === to || !beads.has(from) || !beads.has(to)) return void odd.push({ ends: [from, to], what: 'lost' });
    // `bd dep relate` writes a related link once each way.
    if (kind === 'related' && from > to) [from, to] = [to, from];
    links.set(JSON.stringify([kind, from, to]), { kind, from, to });
  };
  for (const b of beads.values()) {
    const parents = new Set(b.parent ? [b.parent] : []);
    for (const d of b.dependencies) {
      if (d.type === 'parent-child') parents.add(d.depends_on_id);
      // Both keep `bd` from starting or closing the bead while the other is open.
      else if (d.type === 'blocks' || d.type === 'conditional-blocks') add('blocks', d.depends_on_id, b.id);
      else if (d.type === 'related' || d.type === 'relates-to') add('related', b.id, d.depends_on_id);
      // Not a wait for that bead, but for those under it.
      else if (d.type === 'waits-for') odd.push({ ends: [b.id, d.depends_on_id], what: beads.has(d.depends_on_id) ? 'gates' : 'lost' });
    }
    for (const p of parents) add('parent', p, b.id);
  }

  // Drawn: the epic's list, each bead inside with a link to one outside, and from there on what a link leads to. A bead
  // outside ends the walk.
  const next = new Map<string, string[]>();
  const leads = (from: string, to: string) => void (next.get(from)?.push(to) ?? next.set(from, [to]));
  const shown = new Set([id, ...(children.get(id) ?? [])]);
  for (const { kind, from, to } of links.values()) {
    if (kind === 'parent') {
      // The epic's own parent is in its heading. What is under an epic of this one is a number on that one.
      if (to !== id) leads(to, from);
      if (from === id) leads(from, to);
      continue;
    }
    leads(from, to);
    leads(to, from);
    if (inside.has(from) !== inside.has(to)) shown.add(from).add(to);
  }
  for (const x of shown) if (inside.has(x)) for (const y of next.get(x) ?? []) shown.add(y);

  const node = (x: string): TreeNode => {
    const kids = children.get(x) ?? [];
    const under = x !== id && (kids.length > 0 || beads.get(x)!.issue_type === 'epic');
    return {
      card: cards.get(x)!,
      ...(inside.has(x) ? {} : { outside: true as const }),
      ...(under ? { under: { all: kids.length, rest: kids.filter((k) => !shown.has(k)).length } } : {}),
    };
  };
  const rest = [...shown].filter((x) => x !== id).map(node).sort((a, b) => byPriorityThenId(a.card, b.card));
  const count = (what: 'lost' | 'gates') => odd.filter((o) => o.what === what && o.ends.some((x) => inside.has(x) && shown.has(x))).length;
  return { id, nodes: [node(id), ...rest], links: [...links.values()].filter((l) => shown.has(l.from) && shown.has(l.to)), lost: count('lost'), gates: count('gates') };
}
