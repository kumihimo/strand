// The Board's two extra axes: the epic colour on each card, and one lane per milestone.
import type { BeadCard, MilestoneRef } from '../../../src/cockpit/model.ts';
import { EPIC_COLOURS, type EpicRef } from '../../../src/core/epic-colour.ts';
import { boardColumns, type ViewState } from './filter.ts';

/**
 * The epic's place among the theme's colours: the one chosen for it, else one from its id, the same every time. A value
 * that is not in the list is no choice, so nothing from the tracker reaches a style.
 */
function placeOf(epic: Pick<EpicRef, 'id' | 'colour'>): number {
  const chosen = epic.colour === undefined ? -1 : EPIC_COLOURS.indexOf(epic.colour);
  if (chosen >= 0) return chosen + 1;
  let h = 0;
  for (let i = 0; i < epic.id.length; i++) h = (h * 31 + epic.id.charCodeAt(i)) >>> 0;
  return (h % EPIC_COLOURS.length) + 1;
}

/** The epic's colour (index.css), for a dot, an edge or a line; undefined for a bead with no epic. Every view takes it from here. */
export const epicColour = (epic: Pick<EpicRef, 'id' | 'colour'> | undefined): string | undefined => epic && `var(--epic-${placeOf(epic)})`;

/** The same colour as a surface for text, which needs the class `epicfill` on it. */
export const epicFill = (epic: Pick<EpicRef, 'id' | 'colour'> | undefined): string | undefined => epic && `var(--epic-${placeOf(epic)}-fill)`;

/** The key of the lane for beads in no milestone. */
export const NO_MILESTONE_LANE = '(none)';

export type Lane = {
  key: string;
  /** Undefined for the No milestone lane. */
  milestone?: MilestoneRef;
  columns: ReturnType<typeof boardColumns>;
  /** Cards shown in the lane after the filters. */
  shown: number;
};

/**
 * One lane per milestone in the given (lane) order, then No milestone, each with the Board's columns, filter and
 * sort. A card whose milestone is not in the list goes in No milestone. Lanes with no shown card are left out.
 */
export function milestoneLanes(cards: BeadCard[], milestones: readonly MilestoneRef[], v: ViewState, queue: readonly string[] = []): Lane[] {
  const known = new Set(milestones.map((m) => m.id));
  const groups: { key: string; milestone?: MilestoneRef; cards: BeadCard[] }[] = [
    ...milestones.map((m) => ({ key: m.id, milestone: m, cards: cards.filter((c) => c.milestone === m.id) })),
    { key: NO_MILESTONE_LANE, cards: cards.filter((c) => c.milestone === undefined || !known.has(c.milestone)) },
  ];
  const lanes: Lane[] = [];
  for (const g of groups) {
    const columns = boardColumns(g.cards, v, queue);
    const shown = columns.reduce((n, c) => n + c.shown.length, 0);
    if (shown > 0) lanes.push(g.milestone ? { key: g.key, milestone: g.milestone, columns, shown } : { key: g.key, columns, shown });
  }
  return lanes;
}
