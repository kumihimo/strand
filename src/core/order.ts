// The order of beads that no view chooses for itself. Pure, with no Node imports: the server and the cockpit UI share it.

const numeric = new Intl.Collator('en', { numeric: true });

/** Bead ids by the number in each part, so `x-1.9` goes before `x-1.10`. Two different ids are never equal. */
export function compareIds(a: string, b: string): number {
  return numeric.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

/** Most urgent first, then by id. */
export function byPriorityThenId(a: { priority: number; id: string }, b: { priority: number; id: string }): number {
  return a.priority - b.priority || compareIds(a.id, b.id);
}
