// What Strand remembers of worktrees between runs (ADR 0043): empty files in `.strand/worktrees/`, so nothing in them can
// be half written. `<name>` says that this worktree was made once. `<session id>@<name>` says that a session is in it, and
// its time is when a hook of that session last ran there.
import { existsSync, mkdirSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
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

function touch(trackerDir: string, name: string, at: number): void {
  const dir = stateDir(trackerDir, SUB);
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
