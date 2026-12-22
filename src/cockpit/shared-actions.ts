import type { Ctx } from '../cli/ctx.ts';
import { approveSpec } from '../core/approve.ts';
import type { ListedBead } from '../core/bd.ts';
import { StaleEditError, beadVersion } from '../core/edit-bead.ts';
import { dialogOpen } from '../core/sessions.ts';
import { localStage } from '../core/snapshot.ts';
import { isHeld } from '../core/stage.ts';
import type { CockpitTerminals } from '../host/client.ts';

/** What the cockpit's routes and the TUI both do around the core functions, so neither has rules of its own. */

export const STALE = 'This bead changed since you opened it.';

/** What a bead's live sessions are told after the engineer acts on the spec. */
export const APPROVED_LINE = 'Spec approved. Start Build.';
export const changesLine = (note: string): string => `Changes requested: ${note}`;

/**
 * Approve the spec the engineer looked at. With `version` (`BeadDetail.version`), a bead that moved since then is not
 * approved: Claude may have rewritten the criteria beside the button. Throws a StaleEditError for that.
 */
export async function approveShown(ctx: Ctx, id: string, version?: string): Promise<{ warn?: string }> {
  if (version !== undefined) {
    const now = await ctx.beads.show(id);
    if (beadVersion(now) !== version) throw new StaleEditError(now);
  }
  return approveSpec(ctx, id, { by: 'cockpit' });
}

/**
 * Type a line into the bead's live terminals; how many took it. The write to the bead has happened, so a failure here
 * is logged and counts as 0. Nothing is typed while a session of the bead shows a Claude Code dialog: Enter would
 * answer it, and on a plan approval that approves the plan.
 */
export async function typeInto(ctx: Ctx, terminals: Pick<CockpitTerminals, 'typeLine'> | undefined, id: string, line: string): Promise<number> {
  if (!terminals) return 0;
  try {
    if (dialogOpen(ctx.config.trackerDir, id)) {
      ctx.err(`cockpit: ${id} shows a Claude Code dialog, so nothing was typed into its terminal`);
      return 0;
    }
    return await terminals.typeLine(id, line);
  } catch (e) {
    ctx.err(`cockpit: could not type into the terminal: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
}

/** Why the bead cannot start specifying now, if it cannot: only a bead in Backlog, and not on hold, may. */
export function specifyProblem(bead: ListedBead): string | undefined {
  if (localStage(bead) !== 'backlog') return `bead ${bead.id} is not in Backlog`;
  if (isHeld(bead.status)) return `bead ${bead.id} is on hold`;
  return undefined;
}
