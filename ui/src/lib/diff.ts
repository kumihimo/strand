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

/** What else to know about a file at a glance. */
export const fileTags = (f: DiffFile): string[] => [...(f.binary ? ['binary'] : []), ...(f.tooLarge ? ['too large'] : [])];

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

/** The files that have code to show. */
const withCode = (files: readonly DiffFile[]): DiffFile[] => files.filter((f) => f.patch !== undefined);

/** Whether the button for all files collapses them (each is open), expands them, or has nothing to do. */
export function allFiles(files: readonly DiffFile[], open: ReadonlySet<string>): 'expand' | 'collapse' | undefined {
  const some = withCode(files);
  return some.length === 0 ? undefined : some.every((f) => open.has(f.path)) ? 'collapse' : 'expand';
}

/** The files that are open after that button. */
export const afterAll = (files: readonly DiffFile[], open: ReadonlySet<string>): ReadonlySet<string> => new Set(allFiles(files, open) === 'expand' ? withCode(files).map((f) => f.path) : []);

/** The set with `item` in it, or without it when it was. */
export function toggled(set: ReadonlySet<string>, item: string): ReadonlySet<string> {
  const next = new Set(set);
  if (!next.delete(item)) next.add(item);
  return next;
}

/** The height of a line of code, as `--diffs-line-height` in index.css has it. */
const LINE = 18;
/** What @pierre/diffs sets: the height of a row that names a part of the file (`@@`), and the space above the code (8) and below it (its scroll bar, 10). */
const PART = 32;
const PADDING = 18;

/**
 * About how high the code of a patch will be, in pixels. It keeps the room of a file that is open and not drawn yet,
 * so what is under it hardly moves when it is.
 */
export function codeHeight(patch: string, view: DiffView): number {
  let [height, added, removed, code] = [0, 0, 0, false];
  let last = '';
  const endOfChange = () => {
    height += LINE * (view === 'split' ? Math.max(added, removed) : added + removed);
    added = removed = 0;
  };
  for (const line of patch.split('\n')) {
    // A second patch (a type change) has a header of its own.
    if (line.startsWith('diff --git ')) {
      endOfChange();
      if (code) height += PADDING;
      code = false;
    }
    if (line.startsWith('@@ ')) {
      endOfChange();
      // A part that starts at the first line has nothing left out before it, and no such row.
      if (!/^@@ -\d+(,\d+)? \+[01][ ,]/.test(line)) height += PART;
      code = true;
      continue;
    }
    if (!code || line === '') continue;
    // "No newline at end of file" is a row on the side of the line before it.
    if (!line.startsWith('\\')) last = line[0]!;
    if (last === '+') added += 1;
    else if (last === '-') removed += 1;
    else {
      endOfChange();
      height += LINE;
    }
  }
  endOfChange();
  return height + PADDING;
}

export const DIFF_VIEW_KEY = 'strand.diffView';
export const parseDiffView = (v: unknown): DiffView => (v === 'split' ? 'split' : 'unified');
