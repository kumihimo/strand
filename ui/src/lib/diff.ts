import type { BeadDiff, DiffFile, DiffStatus } from '../../../src/core/diff.ts';

export type DiffView = 'unified' | 'split';
export type ShownDiff = Extract<BeadDiff, { state: 'diff' }>;

const STATUS_LABEL: Record<DiffStatus, string> = {
  added: 'added',
  deleted: 'deleted',
  modified: 'modified',
  renamed: 'renamed',
  type: 'type changed',
  conflict: 'conflict',
};
export const statusLabel = (f: DiffFile): string => STATUS_LABEL[f.status];

/** Why a file has no code under its name, or undefined when it has. */
export function noCodeReason(f: DiffFile): string | undefined {
  if (f.patch !== undefined) return undefined;
  if (f.tooLarge) return 'This file is too large to show here.';
  if (f.binary) return 'Binary file, not shown.';
  if (f.status === 'conflict') return 'This file has a merge conflict.';
  // Only counts of 0 say that no line changed. Anything else without code is git leaving it out, as for some conflicts.
  if (f.added === 0 && f.removed === 0) {
    if (f.modeChanged) return f.status === 'renamed' ? 'Renamed, and the file mode changed.' : 'Only the file mode changed.';
    if (f.status === 'renamed') return 'Renamed with no other change.';
    if (f.status === 'added' || f.status === 'deleted') return 'The file is empty.';
  }
  return 'The code of this file could not be shown.';
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Names the bead's branches that are not shown. */
export const othersNote = (others: readonly string[]): string => `This bead also has ${others.length === 1 ? 'the branch' : 'the branches'} ${others.join(', ')}, not shown.`;

/** The lines above the files: what is compared, and what the viewer should know about it. */
export function diffNotes(d: ShownDiff): string[] {
  const out: string[] = [];
  if (d.own) out.push(`All uncommitted changes in this bead's own worktree of ${d.repo}.`);
  else if (d.branch === undefined) out.push(`All uncommitted changes in ${d.repo}. Other beads worked on in this folder share them.`);
  else out.push(`What ${d.branch} changed since it left ${d.base}.`);
  if (d.others?.length) out.push(othersNote(d.others));
  if (d.tooLarge) out.push('This diff is too large to show here, so only its files are listed.');
  if (d.files.length < d.total) out.push(`The first ${d.files.length} of ${d.total} files are listed.`);
  return out;
}

/** `3 files, 10 added, 2 removed`: the counts are left out when a file in the list was not counted. */
export function diffTotals(d: ShownDiff): string {
  const files = plural(d.total, 'file');
  if (d.files.length < d.total) return files;
  const sum = (k: 'added' | 'removed') => d.files.reduce((n, f) => n + (f[k] ?? 0), 0);
  return `${files}, ${sum('added')} added, ${sum('removed')} removed`;
}

/** Changed lines that are drawn before the viewer asks for more. */
export const OPEN_LINES = 1500;

/** The files that start open: from the top, until they add up to OPEN_LINES. The rest open with a click, so a long diff does not hold up the page. */
export function openAtFirst(files: readonly DiffFile[], max: number = OPEN_LINES): Set<string> {
  const open = new Set<string>();
  let lines = 0;
  for (const f of files) {
    if (f.patch === undefined) continue;
    lines += (f.added ?? 0) + (f.removed ?? 0);
    if (lines > max && open.size > 0) break;
    open.add(f.path);
  }
  return open;
}

export const DIFF_VIEW_KEY = 'strand.diffView';
export const parseDiffView = (v: unknown): DiffView => (v === 'split' ? 'split' : 'unified');
