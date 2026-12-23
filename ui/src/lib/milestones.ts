// Milestones in the cockpit: how a due date reads. Pure, unit-tested.
import type { MilestoneRef } from '../../../src/cockpit/model.ts';

/** Today's date as `YYYY-MM-DD`, in local time. */
export function today(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2027-01-15` as `15 Jan 2027`. */
export function formatDate(d: string): string {
  const [y, m, day] = d.split('-').map(Number);
  return `${day} ${MONTHS[m! - 1]} ${y}`;
}

/** The due date as text, and whether it has passed while the milestone is still open. Undefined with no due date. */
export function dueText(m: Pick<MilestoneRef, 'due' | 'status'>, on: string = today()): { text: string; overdue: boolean } | undefined {
  if (!m.due) return undefined;
  const overdue = m.status !== 'closed' && m.due < on;
  return { text: `${overdue ? 'overdue, was due' : 'due'} ${formatDate(m.due)}`, overdue };
}
