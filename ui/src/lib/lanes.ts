// The Board's two extra axes: the epic colour on each card, and one lane per milestone.
import type { BeadCard, MilestoneRef } from '../../../src/cockpit/model.ts';
import { boardColumns, type ViewState } from './filter.ts';

/** How many `--epic-<n>` tokens the theme defines (index.css, light and dark). */
export const EPIC_COLOURS = 8;

/** The epic's colour token, the same every time for the same id; undefined for a bead with no epic. */
export function epicColour(epic: string | undefined): string | undefined {
  if (!epic) return undefined;
  let h = 0;
  for (let i = 0; i < epic.length; i++) h = (h * 31 + epic.charCodeAt(i)) >>> 0;
  return `var(--epic-${(h % EPIC_COLOURS) + 1})`;
}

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
