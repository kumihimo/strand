// Epics and milestones in the cockpit and `strand tui`: which fields each has, which epics can be a parent, and which
// beads can be added. Pure, unit-tested. The question before a close or a delete is in src/core/container-rules.ts.
import type { BeadCard, Epic } from '../../../src/cockpit/model.ts';
import { parentProblem, type ActionFacts } from '../../../src/core/bead-rules.ts';
import type { ContainerKind } from '../../../src/core/container-rules.ts';
import { byPriorityThenId } from '../../../src/core/order.ts';
import { isClosed } from './filter.ts';
import type { NewBeadForm } from './views.ts';

/** What New epic and New milestone ask for. An epic's criteria and repos can be added in Edit. */
export const CONTAINER_FIELDS: Record<ContainerKind, readonly (keyof NewBeadForm)[]> = {
  epic: ['title', 'description', 'priority', 'parent', 'milestone', 'colour'],
  milestone: ['title', 'description', 'priority', 'due'],
};

/** Whether a form for `type` has the field. Only a milestone has a due date, and it has little else. Only an epic has a colour. */
export const hasField = (type: string, field: string): boolean =>
  type === 'milestone' ? (CONTAINER_FIELDS.milestone as readonly string[]).includes(field) : field === 'colour' ? type === 'epic' : field !== 'due';

export const isContainer = (type: string): type is ContainerKind => type === 'epic' || type === 'milestone';

/** The epics a bead can go under: the open ones, and for an epic none that is under it. `now` stays, whatever it is. */
export function parentOptions(epics: readonly Epic[], bead: { id?: string; type: string }, now?: string): Epic[] {
  const facts = new Map(epics.map((e) => [e.id, { type: 'epic', status: e.status, parent: e.parent }]));
  return epics.filter((e) => e.id === now || (e.status !== 'closed' && parentProblem((id) => facts.get(id), bead, e.id) === undefined));
}

/** What the page knows for the Actions menu. The server checks again, with the branch, the PR and the links too. */
export const containerFacts = (c: { type: ContainerKind; status: string; children: number }, chat: boolean): ActionFacts => ({
  type: c.type,
  status: c.status,
  hasBranch: false,
  hasPr: false,
  live: false,
  chat,
  children: c.children,
  dependents: 0,
});

/** The epic or the milestone a card is in now, as the server compares it (`from` of placeBeads). */
export const placeOf = (kind: ContainerKind, c: Pick<BeadCard, 'parent' | 'milestone'>): string | null => (kind === 'epic' ? c.parent : c.milestone) ?? null;

/**
 * The beads Add beads offers for the epic or milestone `id`: those not in it, whose id or title contains the query,
 * grouped by epic (no epic last), by priority inside a group. Closed ones only when asked for. A `ticked` one is always
 * listed: what will be added is in view.
 */
export function addCandidates(cards: readonly BeadCard[], kind: ContainerKind, id: string, query = '', closed = false, ticked: readonly string[] = []): { epic?: string; cards: BeadCard[] }[] {
  const q = query.trim().toLowerCase();
  const groups = new Map<string, BeadCard[]>();
  const offered = cards
    .filter((c) => c.id !== id && placeOf(kind, c) !== id)
    .filter((c) => ticked.includes(c.id) || ((closed || !isClosed(c)) && (!q || c.id.toLowerCase().includes(q) || c.title.toLowerCase().includes(q))))
    .sort(byPriorityThenId);
  for (const c of offered) {
    const k = c.parent ?? '';
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  return [...groups.keys()]
    .sort((a, b) => (a === '' ? 1 : 0) - (b === '' ? 1 : 0) || a.localeCompare(b))
    .map((k) => (k ? { epic: k, cards: groups.get(k)! } : { cards: groups.get(k)! }));
}

/** The ticks that still stand once the list is read again: a bead that is gone, or in it by now, has none. */
export function keepTicks(cards: readonly BeadCard[], kind: ContainerKind, id: string, ticked: string[]): string[] {
  const offered = new Set(addCandidates(cards, kind, id, '', true).flatMap((g) => g.cards.map((c) => c.id)));
  const left = ticked.filter((x) => offered.has(x));
  return left.length === ticked.length ? ticked : left;
}

/** After a bead is taken out. A bead needs an epic before its Edit form saves again; an epic does not. */
export const takenOutText = (kind: ContainerKind, id: string, type: string): string =>
  kind === 'milestone' ? `${id} is in no milestone now.` : isContainer(type) ? `${id} is under no epic now.` : `${id} is in no epic now. Editing it asks for one.`;
