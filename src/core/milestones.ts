// Milestones: release targets beside epics. A milestone is a bead of type `milestone`; a bead joins one with a
// single `milestone:<id>` label. The pure helpers have no Node imports, so the cockpit UI can use them.
import type { Ctx } from '../cli/ctx.ts';
import type { Bead, ListedBead } from './bd.ts';
import { ActionError, BEAD_ID } from './bead-rules.ts';
import { captureProblems } from './facts.ts';

export const MILESTONE_TYPE = 'milestone';
const PREFIX = 'milestone:';

/** What lanes, filters and forms need to know about a milestone. `due` is a `YYYY-MM-DD` date. */
export type MilestoneRef = { id: string; title: string; status: string; priority: number; due?: string };

/** The milestone id the labels name, if any (the first `milestone:` label). */
export function milestoneOf(labels: readonly string[]): string | undefined {
  return labels.find((l) => l.startsWith(PREFIX))?.slice(PREFIX.length) || undefined;
}

export const milestoneLabel = (id: string): string => `${PREFIX}${id}`;

/** Open before closed, then due date ascending (none last), then priority, then title. */
export function orderMilestones<T extends MilestoneRef>(list: readonly T[]): T[] {
  const closed = (m: T) => (m.status === 'closed' ? 1 : 0);
  return [...list].sort(
    (a, b) =>
      closed(a) - closed(b) ||
      (a.due === undefined ? 1 : 0) - (b.due === undefined ? 1 : 0) ||
      (a.due ?? '').localeCompare(b.due ?? '') ||
      a.priority - b.priority ||
      a.title.localeCompare(b.title) ||
      a.id.localeCompare(b.id),
  );
}

/** The date part of bd's `due_at` (`2027-01-15T00:00:00Z`), or undefined. */
export function dueDateOf(dueAt: string | undefined): string | undefined {
  return dueAt && /^\d{4}-\d{2}-\d{2}/.test(dueAt) ? dueAt.slice(0, 10) : undefined;
}

/** A due date is a real calendar date written `YYYY-MM-DD`. */
export function isDueDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

/** Throw unless `id` names a milestone bead in `rows`. */
function checkMilestone(rows: readonly Pick<ListedBead, 'id' | 'issue_type'>[], id: unknown): string {
  if (typeof id !== 'string' || !BEAD_ID.test(id)) throw new ActionError('invalid', `invalid milestone ${String(id)}`);
  if (rows.find((r) => r.id === id)?.issue_type !== MILESTONE_TYPE) throw new ActionError('invalid', `${id} is not a milestone`);
  return id;
}

/** Throw unless `id` names a milestone bead (one `bd list`). For createBead and editBead. */
export async function assertMilestone(beads: Pick<Ctx['beads'], 'listAll'>, id: unknown): Promise<string> {
  return checkMilestone(await beads.listAll(), id);
}

/** The label changes that put a bead with `labels` in `milestone` (null: in none). */
export function milestoneLabelEdit(labels: readonly string[], milestone: string | null): { removeLabels: string[]; addLabels: string[] } {
  const want = milestone === null ? [] : [milestoneLabel(milestone)];
  const have = labels.filter((l) => l.startsWith(PREFIX));
  return { removeLabels: have.filter((l) => !want.includes(l)), addLabels: want.filter((l) => !have.includes(l)) };
}

/**
 * Put each bead in `milestone`, or in none when it is null: one `bd list` to check every id, then one `bd update`
 * per bead that changes. Nothing is written when any id is wrong.
 */
export async function setMilestone(ctx: Pick<Ctx, 'beads'>, ids: unknown, milestone: unknown): Promise<{ changed: number }> {
  if (!Array.isArray(ids) || ids.length === 0) throw new ActionError('invalid', 'no beads given');
  for (const id of ids) if (typeof id !== 'string' || !BEAD_ID.test(id)) throw new ActionError('invalid', `invalid bead id ${String(id)}`);
  const rows = await ctx.beads.listAll();
  const target = milestone === null ? null : checkMilestone(rows, milestone);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const edits: { id: string; f: ReturnType<typeof milestoneLabelEdit> }[] = [];
  for (const id of new Set(ids as string[])) {
    const b = byId.get(id);
    if (!b) throw new ActionError('not-found', `bead ${id} not found`);
    if (b.issue_type === MILESTONE_TYPE) throw new ActionError('invalid', 'a milestone cannot be put in a milestone');
    const f = milestoneLabelEdit(b.labels, target);
    if (f.removeLabels.length || f.addLabels.length) edits.push({ id, f });
  }
  for (const { id, f } of edits) await ctx.beads.update(id, f);
  return { changed: edits.length };
}

/** File a milestone bead: a title of at most 60 characters, an optional `YYYY-MM-DD` due date and description. */
export async function createMilestone(ctx: Pick<Ctx, 'beads'>, i: { title?: unknown; due?: unknown; description?: unknown }): Promise<Bead> {
  if (typeof i.title !== 'string' || !i.title.trim()) throw new ActionError('invalid', 'title is required');
  const problem = captureProblems({ title: i.title, type: MILESTONE_TYPE })[0];
  if (problem) throw new ActionError('invalid', problem);
  if (i.due !== undefined && i.due !== '' && !isDueDate(i.due)) throw new ActionError('invalid', 'due date must be a date written YYYY-MM-DD');
  if (i.description !== undefined && typeof i.description !== 'string') throw new ActionError('invalid', 'invalid description');
  const f: Parameters<Ctx['beads']['create']>[0] = { title: i.title.trim(), type: MILESTONE_TYPE, priority: 2 };
  if (i.due) f.due = i.due as string;
  if (i.description) f.description = i.description;
  return ctx.beads.create(f);
}
