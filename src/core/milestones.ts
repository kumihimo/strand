// Milestones: release targets beside epics. A milestone is a bead of type `milestone`; a bead joins one with a
// single `milestone:<id>` label. The pure helpers have no Node imports, so the cockpit UI can use them.
import type { ListedBead } from './bd.ts';
import { ActionError, BEAD_ID } from './bead-rules.ts';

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

/** Throw unless `id` names an open milestone in `rows`. */
export function checkMilestone(rows: readonly Pick<ListedBead, 'id' | 'issue_type' | 'status'>[], id: unknown): string {
  if (typeof id !== 'string' || !BEAD_ID.test(id)) throw new ActionError('invalid', `${String(id)} is not a bead id.`);
  const m = rows.find((r) => r.id === id);
  if (m?.issue_type !== MILESTONE_TYPE) throw new ActionError('invalid', `${id} is not a milestone. Choose a milestone.`);
  if (m.status === 'closed') throw new ActionError('invalid', `Milestone ${id} is closed. Reopen it, or choose another.`);
  return id;
}

/** The label changes that put a bead with `labels` in `milestone` (null: in none). */
export function milestoneLabelEdit(labels: readonly string[], milestone: string | null): { removeLabels: string[]; addLabels: string[] } {
  const want = milestone === null ? [] : [milestoneLabel(milestone)];
  const have = labels.filter((l) => l.startsWith(PREFIX));
  return { removeLabels: have.filter((l) => !want.includes(l)), addLabels: want.filter((l) => !have.includes(l)) };
}
