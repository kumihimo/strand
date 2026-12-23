// How far along an epic or a milestone is. Pure, and shared by the cockpit and `strand tui`.
import type { Epic, Milestone } from '../../../src/cockpit/model.ts';
import type { SegmentKey } from './views.ts';

/** Closed beads over all, as a whole percent: 100 only when all are closed, 0 only when none are. Undefined with no beads. */
export function percentDone(done: number, total: number): number | undefined {
  if (total <= 0) return undefined;
  if (done <= 0) return 0;
  if (done >= total) return 100;
  return Math.min(99, Math.max(1, Math.round((done / total) * 100)));
}

/** `total`, not the children: those may be filtered. */
export const epicProgress = (e: Pick<Epic, 'counts' | 'total'>): number | undefined => percentDone(e.counts.closed, e.total);
export const milestoneProgress = (m: Pick<Milestone, 'done' | 'total'>): number | undefined => percentDone(m.done, m.total);

export const percentText = (percent: number | undefined, empty = 'No beads'): string => (percent === undefined ? empty : `${percent}%`);

/** What an epic with no beads says. Epics under it are not its beads, but they are there. */
export const epicEmptyText = (e: Pick<Epic, 'subEpics'>): string => (e.subEpics > 0 ? 'No beads of its own' : 'No beads');

/*
 * How a progress bar is drawn. Filled to the full height means done and nothing else, on both pages, in a colour no
 * state has. The open part is hollow, with an epic's open states as a thin line along its foot. So a bar at 0% looks
 * empty whatever its states. test/theme-contrast.test.ts reads the colour at the end of each.
 */
const OUTLINE = 'ring-1 ring-inset ring-muted-foreground';
export const DONE_PART = 'h-2.5 bg-foreground';
/** The same, for shadcn's Progress, whose filled part takes no class of its own. */
export const DONE_FILL = 'h-2.5 *:data-[slot=progress-indicator]:bg-foreground';
export const OPEN_PART = `h-2.5 ${OUTLINE}`;
export const STATE_STRIPS: Record<Exclude<SegmentKey, 'closed'>, string> = {
  inProgress: 'h-0.75 bg-info',
  ready: 'h-0.75 bg-success',
  blocked: 'h-0.75 bg-destructive',
  other: `h-0.75 ${OUTLINE}`,
};
