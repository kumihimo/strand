import type { Ctx } from '../cli/ctx.ts';
import type { ListedBead } from './bd.ts';
import { ActionError, actionFacts, closeReasonProblem, closeVerdict, commentProblem, deleteVerdict, reopenVerdict, type ActionFacts, type Verdict } from './bead-rules.ts';
import { unbindBead } from './binding.ts';
import { isContainerType, planApprovedAt } from './facts.ts';
import { forgetReview } from './review-store.ts';
import { loadSnapshot } from './snapshot.ts';
import { beginBead } from './worktree.ts';

type ActionCtx = Pick<Ctx, 'beads' | 'config'>;
type Live = { hasLiveTerminal: boolean };

/** The bead, and the verdict `rule` gives it on one snapshot. Throws when the bead is unknown or the rule refuses. */
async function checked(ctx: ActionCtx, id: string, live: boolean, rule: (f: ActionFacts) => Verdict): Promise<ListedBead> {
  const s = await loadSnapshot(ctx.beads);
  const b = s.beads.get(id);
  if (!b) throw new ActionError('not-found', `bead ${id} not found`);
  const v = rule(actionFacts(s.beads, b, live));
  if (!v.ok) throw new ActionError('refused', v.reason);
  return b;
}

/** An epic or a milestone has beads in it, which these actions do not look at. */
const notContainer = (rule: (f: ActionFacts) => Verdict) => (f: ActionFacts): Verdict =>
  isContainerType(f.type) ? { ok: false, reason: `Close or delete ${f.type === 'epic' ? 'an epic' : 'a milestone'} with its own command.` } : rule(f);

/**
 * Delete a bead that nothing points at (`deleteVerdict`), then clear it from every session bound to it.
 * Artefacts and archived transcripts stay on disk. The caller takes it off the work queue.
 * An epic or a milestone goes through `deleteContainer`, which looks after the beads in it.
 */
export async function deleteBead(ctx: ActionCtx, id: string, o: Live): Promise<{ unbound: number; failed: number }> {
  await checked(ctx, id, o.hasLiveTerminal, notContainer(deleteVerdict));
  await ctx.beads.delete(id);
  forgetReview(ctx.config.trackerDir, id);
  return unbindBead(ctx.config.trackerDir, id);
}

/** Close a bead as won't do with the engineer's reason (`closeVerdict`), then clear it from its sessions. */
export async function closeWontDo(ctx: ActionCtx, id: string, reason: string, o: Live): Promise<{ unbound: number; failed: number }> {
  const bad = closeReasonProblem(reason);
  if (bad) throw new ActionError('invalid', bad);
  await checked(ctx, id, o.hasLiveTerminal, notContainer(closeVerdict));
  await ctx.beads.close(id, `won't do: ${reason.trim()}`);
  return unbindBead(ctx.config.trackerDir, id);
}

/** Reopen a closed bead that has no branch (`reopenVerdict`). An approved plan puts it back in progress. */
export async function reopenBead(ctx: ActionCtx, id: string): Promise<{ status: 'open' | 'in_progress' }> {
  const b = await checked(ctx, id, false, reopenVerdict);
  await ctx.beads.reopen(id);
  if (planApprovedAt(b.notes) === undefined) return { status: 'open' };
  beginBead(ctx.config, { ...b, status: 'open' });
  await ctx.beads.setStatus(id, 'in_progress');
  return { status: 'in_progress' };
}

/** Add the engineer's comment to a bead, as typed. */
export async function addComment(ctx: ActionCtx, id: string, text: string): Promise<void> {
  const bad = commentProblem(text);
  if (bad) throw new ActionError('invalid', bad);
  await checked(ctx, id, false, () => ({ ok: true }));
  await ctx.beads.comment(id, text);
}
