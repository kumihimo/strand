// What Strand remembers of worktrees between runs (ADR 0043): empty files in `.strand/worktrees/`, so nothing in them can
// be half written. `<name>` says that this worktree was made once. `<session id>@<name>` says that a session is in it, and
// its time is when a hook of that session last ran there. `.strand/began-<mode>/<bead id>` says how a bead in progress began
// (ADR 0056).
import { existsSync, mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { BranchMode } from './config.ts';
import { assertSafeSegment, removeState, stateDir, stateEntries } from './state.ts';

const SUB = 'worktrees';

/**
 * A session that has not been heard of for this long no longer counts: it crashed. Time and not a pid, since a hook does
 * not know Claude's pid: on Windows its parent is a shell that is gone at once. Long, since an open terminal may be left
 * alone for days, and since a worktree is only removed when nothing in it would be lost anyway.
 */
export const SILENT_MS = 14 * 24 * 60 * 60_000;
/** After a /clear the next session starts within moments, under another id. */
const CLEAR_MS = 60_000;

const sameName = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

function touch(trackerDir: string, name: string, at: number, sub = SUB): void {
  const dir = stateDir(trackerDir, sub);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  if (!existsSync(file)) writeFileSync(file, '');
  utimesSync(file, new Date(at), new Date(at));
}

/** This worktree is made: its bead is a worktree bead from now on, also when the folder is gone. */
export function markMade(trackerDir: string, worktree: string): void {
  touch(trackerDir, basename(worktree), Date.now());
}

export const wasMade = (trackerDir: string, name: string): boolean => existsSync(join(stateDir(trackerDir, SUB), name));

/** Strand has made a worktree for this tracker's beads at some time. */
export const everMade = (trackerDir: string): boolean => existsSync(stateDir(trackerDir, SUB));

const beganSub = (mode: BranchMode) => `began-${mode}`;

/** How this bead's branch is made, as written down when it was started. It counts only while the bead is in progress. */
export function began(trackerDir: string, id: string): BranchMode | undefined {
  return (['worktree', 'gitbutler'] as const).find((mode) => existsSync(join(stateDir(trackerDir, beganSub(mode)), id)));
}

/** Write down how a bead begins. The worktree mark counts when both are there, so a crash between the two leaves one answer. */
export function markBegan(trackerDir: string, id: string, mode: BranchMode): void {
  assertSafeSegment(id, 'bead id');
  if (mode === 'gitbutler') removeState(trackerDir, beganSub('worktree'), id);
  touch(trackerDir, id, Date.now(), beganSub(mode));
  if (mode === 'worktree') removeState(trackerDir, beganSub('gitbutler'), id);
}

/** The bead went back to Backlog, closed or was deleted: the next start of it is a new one. Never throws, since that has happened. */
export function forgetBegan(trackerDir: string, id: string): void {
  try {
    assertSafeSegment(id, 'bead id');
    for (const mode of ['worktree', 'gitbutler'] as const) removeState(trackerDir, beganSub(mode), id);
  } catch {
    // A mark that stays counts only for a bead in progress, and every start writes it anew.
  }
}

/** A bead of this tracker has begun with worktrees at some time. */
export const anyBeganInWorktrees = (trackerDir: string): boolean => existsSync(stateDir(trackerDir, beganSub('worktree')));

/** A hook of the session ran in this worktree. */
export function enter(trackerDir: string, sessionId: string, worktree: string): void {
  assertSafeSegment(sessionId, 'session id');
  touch(trackerDir, `${sessionId}@${basename(worktree)}`, Date.now());
}

/** The session ended. After a /clear its worktrees stay taken for a moment, until the session that replaces it is there. */
export function leave(trackerDir: string, sessionId: string, cleared = false): void {
  for (const { name } of stateEntries(trackerDir, SUB)) {
    if (!name.startsWith(`${sessionId}@`)) continue;
    if (cleared) touch(trackerDir, name, Date.now() - SILENT_MS + CLEAR_MS);
    else removeState(trackerDir, SUB, name);
  }
}

/** The sessions in this worktree that were heard of lately. */
export function sessionsIn(trackerDir: string, worktree: string): string[] {
  return stateEntries(trackerDir, SUB).flatMap(({ name, path }) => {
    const at = name.lastIndexOf('@');
    if (at < 0 || !sameName(name.slice(at + 1), basename(worktree))) return [];
    const seen = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    return seen !== undefined && Date.now() - seen < SILENT_MS ? [name.slice(0, at)] : [];
  });
}
