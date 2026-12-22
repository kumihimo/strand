// Milestones in the cockpit: how a due date reads, the New milestone form checks, and what Add beads offers. Pure, unit-tested.
import type { BeadCard, MilestoneRef } from '../../../src/cockpit/model.ts';
import { isDueDate } from '../../../src/core/milestones.ts';
import { byPriorityThenId } from '../../../src/core/order.ts';
import { TITLE_MAX } from './views.ts';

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


/** What is wrong with a New milestone form, by field; empty when it can be sent. */
export function newMilestoneProblems(title: string, due: string): Partial<Record<'title' | 'due', string>> {
  const out: Partial<Record<'title' | 'due', string>> = {};
  const t = title.trim();
  if (!t) out.title = 'Give the milestone a name.';
  else if (t.length > TITLE_MAX) out.title = `Keep the name to ${TITLE_MAX} characters.`;
  if (due && !isDueDate(due)) out.due = 'Pick a date, or leave it empty.';
  return out;
}

/**
 * The beads the Add beads dialog offers for milestone `id`: open beads not already in it, whose id or title
 * contains the query, grouped by epic (no epic last), by priority inside a group.
 */
export function addCandidates(cards: readonly BeadCard[], id: string, query = ''): { epic?: string; cards: BeadCard[] }[] {
  const q = query.trim().toLowerCase();
  const groups = new Map<string, BeadCard[]>();
  const open = cards
    .filter((c) => c.status !== 'closed' && c.stage !== 'done' && c.milestone !== id)
    .filter((c) => !q || c.id.toLowerCase().includes(q) || c.title.toLowerCase().includes(q))
    .sort(byPriorityThenId);
  for (const c of open) {
    const k = c.parent ?? '';
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }
  return [...groups.keys()]
    .sort((a, b) => (a === '' ? 1 : 0) - (b === '' ? 1 : 0) || a.localeCompare(b))
    .map((k) => (k ? { epic: k, cards: groups.get(k)! } : { cards: groups.get(k)! }));
}
