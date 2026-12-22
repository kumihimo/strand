// Where a bead's git worktree is, and whether a bead uses one (ADR 0043). Files only: the hooks load this on every
// edit. The git commands that make and remove a worktree are in worktree-git.ts.
import { existsSync, readFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, relative, sep } from 'node:path';
import { BEAD_ID } from './bead-rules.ts';
import type { BranchMode } from './config.ts';
import { branchesOf } from './facts.ts';
import { folderKey, linkedWorktree, realFolder, sameFolder } from './folders.ts';
import { beadBranch } from './naming.ts';
import { everMade, wasMade } from './presence.ts';
import { beadSessions, sessionsFor } from './sessions.ts';

/** What decides a bead's folder: the config has it all, and so do the hooks' dependencies. */
export type Place = { workspaceRoot: string; trackerDir: string; branches?: BranchMode; butPath?: string };

/** The folder of all worktrees, in the workspace root. Two letters: a worktree's paths should be no longer than its repo's (Windows). */
export const WORKTREES_FOLDER = 'wt';

export const worktreesRoot = (workspaceRoot: string): string => join(workspaceRoot, WORKTREES_FOLDER);

/** A bead id that may be a folder name on every OS: no `..`, no dot at the end, no Windows device name. */
const isFolderName = (id: string): boolean =>
  BEAD_ID.test(id) && !id.includes('..') && !id.endsWith('.') && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(id);

/** `<workspace>/wt/<bead id>`. */
export function worktreeDir(workspaceRoot: string, id: string): string {
  if (!isFolderName(id)) throw new Error(`bead id ${id} cannot name a worktree folder`);
  return join(worktreesRoot(workspaceRoot), id);
}

/** Whether `dir` is the place of a worktree: directly in the worktrees folder, under a name a bead could have. */
export function isWorktreePlace(workspaceRoot: string, dir: string): boolean {
  return isFolderName(basename(dir)) && sameFolder(dirname(dir), worktreesRoot(workspaceRoot));
}

/** The worktree folder that `dir` is in, or undefined. Written as `dir` is where that names it. */
export function worktreeAt(workspaceRoot: string, dir: string): string | undefined {
  const root = worktreesRoot(workspaceRoot);
  const key = folderKey(root);
  for (let d = dir; dirname(d) !== d; d = dirname(d)) {
    if (isFolderName(basename(d)) && folderKey(dirname(d)) === key) return d;
  }
  // A drive or a link that leads into the worktree, or its short Windows name: only the real path has its name.
  const name = relative(realFolder(root), realFolder(dir)).split(sep)[0]!;
  return isFolderName(name) ? join(root, name) : undefined;
}

/** False on a machine that never used worktrees: nothing else here needs to be asked then. */
export const usesWorktrees = (p: Place): boolean => p.branches === 'worktree' || existsSync(worktreesRoot(p.workspaceRoot)) || everMade(p.trackerDir);

/** A worktree folder's name is this bead's id, or was before `strand migrate-prefix` gave it another prefix. */
const namedAfter = (name: string, id: string): boolean => name === id || name.split('-').at(-1) === id.split('-').at(-1);

/** The bead's worktree folder when it has one, or had one: Strand made it, or a session of it began there. It may be gone from the disk. */
export function worktreeOf(p: Place, id: string): string | undefined {
  if (!isFolderName(id) || !usesWorktrees(p)) return undefined;
  const own = worktreeDir(p.workspaceRoot, id);
  if (existsSync(own) || wasMade(p.trackerDir, id)) return own;
  return sessionsFor(p.trackerDir, id)
    .map((e) => e.cwd)
    .findLast((c): c is string => c !== undefined && isWorktreePlace(p.workspaceRoot, c) && namedAfter(basename(c), id));
}

/** GitButler's program is there: at the configured path or on PATH. */
function hasBut(p: Place): boolean {
  if (p.butPath && existsSync(p.butPath)) return true;
  const names = process.platform === 'win32' ? ['but.exe', 'but.cmd'] : ['but'];
  const dirs = (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean);
  return dirs.some((d) => names.some((n) => existsSync(join(d, n))));
}

/**
 * How this bead's branch is made. A bead stays in the mode it began in, whatever the setting says now: one that has or
 * had a worktree keeps it, and another branch was made in GitButler. Only a bead with neither follows the setting. In
 * worktree mode without GitButler installed, every bead is a worktree bead: the other way could not be followed.
 */
export function beadMode(p: Place, bead: { id: string; labels: string[] }): BranchMode {
  if (worktreeOf(p, bead.id) !== undefined) return 'worktree';
  return p.branches === 'worktree' && (branchesOf(bead.labels).length === 0 || !hasBut(p)) ? 'worktree' : 'gitbutler';
}

/** The bead's worktree when it is on disk, for a reader that must not make one. */
export function existingWorktree(p: Place, id: string): string | undefined {
  const dir = worktreeOf(p, id);
  return dir !== undefined && existsSync(dir) ? dir : undefined;
}

/** The bead a worktree folder belongs to. */
export function beadOfWorktree(p: Place, dir: string, known: { has(id: string): boolean }): string | undefined {
  const name = basename(dir);
  if (known.has(name)) return name;
  return beadSessions(p.trackerDir).findLast((e) => e.cwd !== undefined && known.has(e.beadId) && namedAfter(name, e.beadId) && sameFolder(e.cwd, dir))?.beadId;
}

/** The remote's default branch as `git clone` wrote it down, such as `origin/main`: for a text that names it, without a git call. */
export function defaultBranchText(repoDir: string): string {
  try {
    return /^ref: refs\/remotes\/(\S+)/.exec(readFileSync(join(repoDir, '.git', 'refs', 'remotes', 'origin', 'HEAD'), 'utf8'))?.[1] ?? 'origin/main';
  } catch {
    return 'origin/main';
  }
}

/**
 * What Claude is told about a worktree bead's branch: where it works, and how to make the branch, commit and push.
 * One text for the bead context and the prompt reminder, so the skill needs no second copy for this mode.
 */
export function worktreeLines(p: Place & { branchPrefix?: string }, bead: { id: string; labels: string[] }): string[] {
  const dir = existingWorktree(p, bead.id);
  if (!dir) return [`Worktree: none yet. Run strand worktree ${bead.id}, then work only in the folder it prints.`];
  const branch = beadBranch(bead);
  const lines = [`Worktree: ${dir}. This bead's edits, commits and tests happen only there.`];
  if (!branch) {
    const base = defaultBranchText(linkedWorktree(dir)?.main ?? dir);
    return [...lines, `Branch: none yet. Make one in the worktree: git fetch origin, then git switch --no-track -c ${p.branchPrefix ?? '<username>'}/<topic> ${base}`];
  }
  return [...lines, `Commit with: git add <files>, then git commit -m "..." on branch ${branch}`, `Push with: git push -u origin ${branch}, once strand pr has opened the PR`];
}
