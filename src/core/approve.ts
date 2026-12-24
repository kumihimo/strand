import type { Ctx } from '../cli/ctx.ts';
import type { Bead, ListedBead } from './bd.ts';
import { ActionError, closedBead, noBead } from './bead-rules.ts';
import { bindingsFor, patchBinding } from './binding.ts';
import { criteriaHash } from './criteria-hash.ts';
import { criteriaBaseline, isContainerType, parseCriteria, planApprovedAt, specProblems } from './facts.ts';
import { specHash, writeSentBack } from './notice-store.ts';
import { isWorkItem, loadSnapshot, localStage } from './snapshot.ts';
import type { Stage } from './stage.ts';
import { checkBuild, wipCounts } from './wip.ts';

export const NOTE_PROBLEM = 'Write what needs to change, in at most 2000 characters.';

type ApproveCtx = Pick<Ctx, 'beads' | 'config'>;

/** The spec was approved before: no error for the hooks, which approve what may be approved already. */
export class ApprovedAlreadyError extends ActionError {
  constructor(id: string) {
    super('refused', `The spec of ${id} is approved already.`);
  }
}

/** The spec does not meet the approval rules. The message joins every problem with "; ". */
export class SpecProblemsError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`The spec is not ready. ${problems.join('; ')}`);
    this.name = 'SpecProblemsError';
    this.problems = problems;
  }
}

/** The WIP check for approving `id`: open work items count, except the bead being approved. */
export function approvalWip(
  items: { id: string; stage: Stage; status: string }[],
  id: string,
  wip: Ctx['config']['wip'],
): { ok: boolean; reason?: string } {
  return checkBuild(wipCounts(items.filter((i) => i.id !== id)), wip, wip.mode);
}

/**
 * Approve the spec: write `plan-approved <ISO>` and, when criteria exist, the `criteria <hash>` baseline.
 * Every door (plan approval, a claim, `strand approve`, the cockpit button) comes through here.
 * In `warn` mode a full WIP limit comes back as `warn`; in `refuse` mode it throws.
 */
export async function approveSpec(
  ctx: ApproveCtx,
  id: string,
  opts: { by: 'plan' | 'claim' | 'cli' | 'cockpit'; now?: Date },
): Promise<{ warn?: string }> {
  const snap = await loadSnapshot(ctx.beads);
  const b = snap.beads.get(id);
  if (!b) throw new ActionError('not-found', noBead(id));
  if (b.status === 'closed') throw new ActionError('refused', closedBead(id));
  if (planApprovedAt(b.notes) !== undefined) throw new ApprovedAlreadyError(id);
  const hasCriteria = parseCriteria(b.acceptance_criteria).length > 0;
  // An approved plan or a claim may come before the criteria exist; the engineer's own approval checks the spec.
  if (opts.by === 'cli' || opts.by === 'cockpit') {
    const problems = specProblems({ type: b.issue_type, description: b.description, acceptance: b.acceptance_criteria });
    if (problems.length) throw new SpecProblemsError(problems);
  }
  // An epic or a milestone is not a work item: it never counts toward WIP, so approving one is never held back by it.
  const items = [...snap.beads.values()].filter(isWorkItem).map((x) => ({ id: x.id, stage: localStage(x), status: x.status }));
  const wip: { ok: boolean; reason?: string } = isContainerType(b.issue_type) ? { ok: true } : approvalWip(items, id, ctx.config.wip);
  if (!wip.ok) throw new ActionError('refused', `${wip.reason} Finish a bead first, or choose Warn under Settings > Work in progress.`);
  await ctx.beads.note(id, `plan-approved ${(opts.now ?? new Date()).toISOString()}`);
  if (hasCriteria) await ctx.beads.note(id, `criteria ${criteriaHash(b.acceptance_criteria)}`);
  for (const { sessionId } of bindingsFor(ctx.config.trackerDir, id)) {
    patchBinding(ctx.config.trackerDir, sessionId, { approved: true });
  }
  return wip.reason ? { warn: wip.reason } : {};
}

async function loadOne(ctx: ApproveCtx, id: string): Promise<ListedBead> {
  const b = (await loadSnapshot(ctx.beads)).beads.get(id);
  if (!b) throw new ActionError('not-found', noBead(id));
  return b;
}

/** Write a `criteria <hash>` baseline line for this acceptance text. */
export async function writeBaseline(ctx: ApproveCtx, id: string, acceptance: string | undefined): Promise<void> {
  await ctx.beads.note(id, `criteria ${criteriaHash(acceptance)}`);
}

/** Write the first `criteria <hash>` line when the bead is approved, has criteria and no baseline yet. */
export async function recordBaseline(ctx: ApproveCtx, id: string): Promise<void> {
  const b = await loadOne(ctx, id);
  if (planApprovedAt(b.notes) === undefined || criteriaBaseline(b.notes) !== undefined) return;
  if (parseCriteria(b.acceptance_criteria).length === 0) return;
  await writeBaseline(ctx, id, b.acceptance_criteria);
}

/** True when a baseline exists and the criteria text no longer matches it. */
export function criteriaChanged(b: ListedBead | Bead): boolean {
  const base = criteriaBaseline(b.notes);
  return base !== undefined && base !== criteriaHash(b.acceptance_criteria);
}

/**
 * The engineer accepted the changed criteria: write a new baseline line. Only for an open, approved bead
 * with criteria: a baseline of nothing would make the first real criteria read as changed.
 */
export async function acceptCriteria(ctx: ApproveCtx, id: string): Promise<void> {
  const b = await loadOne(ctx, id);
  if (b.status === 'closed') throw new ActionError('refused', closedBead(id));
  if (planApprovedAt(b.notes) === undefined) throw new ActionError('refused', `The spec of ${id} is not approved yet. Approve it first.`);
  if (parseCriteria(b.acceptance_criteria).length === 0) throw new ActionError('refused', `Bead ${id} has no criteria yet. Write them first.`);
  await writeBaseline(ctx, id, b.acceptance_criteria);
}

/**
 * The engineer asked for changes to the spec. The stage does not move. Which spec it was about is kept, so that the desktop
 * tells when another one waits (ADR 0059); without that the request goes through all the same.
 */
export async function requestChanges(ctx: ApproveCtx, id: string, note: string): Promise<void> {
  if (typeof note !== 'string' || note.length < 1 || note.length > 2000) throw new ActionError('invalid', NOTE_PROBLEM);
  // Read before the request is written: whoever sees it may change the spec at once.
  const spec = await loadOne(ctx, id).then(specHash, () => undefined);
  await ctx.beads.comment(id, `changes requested: ${note}`);
  try {
    if (spec !== undefined) writeSentBack(ctx.config.trackerDir, id, spec);
  } catch {
    // The Board still shows the bead when it waits again.
  }
}
