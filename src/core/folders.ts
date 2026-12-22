import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** True when two folder paths name the same folder (realpath when it exists; case-insensitive on win32). */
export function sameFolder(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const norm = (x: string) => {
    let r = x;
    try {
      r = realpathSync.native(x);
    } catch {
      // not on this machine: compare as written
    }
    const out = p.resolve(r);
    return platform === 'win32' ? out.toLowerCase() : out;
  };
  return norm(a) === norm(b);
}

/** True when two folder names under one parent name the same folder: case-insensitive on win32. */
export function sameRepoName(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Path rules by how the path is written, so a Windows path is read as one wherever this runs. */
const rulesFor = (p: string): typeof path.posix => (/^([A-Za-z]:[\\/]|\\\\)/.test(p) ? path.win32 : process.platform === 'win32' ? path.win32 : path.posix);

/** `steps` applied to the absolute folder `from`, one after the other, as `cd` would. Git Bash's `/c/dev` reads as `c:/dev`. */
export function resolveFrom(from: string, ...steps: string[]): string {
  const p = rulesFor(from);
  return p.resolve(from, ...(p === path.win32 ? steps.map((s) => s.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:/')) : steps));
}

/** The real path of `x`, or of its nearest parent that exists with the rest as written: a new file has no real path yet. */
function realOf(x: string, p: typeof path.posix): string {
  const full = p.resolve(x);
  for (let dir = full, rest = ''; ; ) {
    try {
      return p.join(realpathSync.native(dir), rest);
    } catch {
      const up = p.dirname(dir);
      if (up === dir) return full;
      rest = p.join(p.basename(dir), rest);
      dir = up;
    }
  }
}

/** True when `child` is the folder `parent` or lies in it. Links are followed; Windows paths ignore case. */
export function insideFolder(child: string, parent: string): boolean {
  const p = rulesFor(parent);
  const norm = (x: string) => (p === path.win32 ? realOf(x, p).toLowerCase() : realOf(x, p));
  const rel = p.relative(norm(parent), norm(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

/** A linked git worktree, read from its `.git` file: `gitDir` is its own part of the repo, `main` the folder it was made from. */
export type LinkedWorktree = { top: string; gitDir: string; main: string };

const readLine = (file: string): string | undefined => {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return undefined;
  }
};

/** The linked worktree whose top folder is `dir`, or undefined. Files only, no git. A bare repo's worktree has no main folder and is none. */
export function linkedWorktree(dir: string): LinkedWorktree | undefined {
  const link = /^gitdir: (.+)$/.exec(readLine(path.join(dir, '.git')) ?? '')?.[1];
  if (!link) return undefined;
  const gitDir = path.resolve(dir, link);
  const common = readLine(path.join(gitDir, 'commondir')); // a submodule's `.git` file leads to a folder without one
  if (!common) return undefined;
  const commonDir = path.resolve(gitDir, common);
  return path.basename(commonDir) === '.git' ? { top: dir, gitDir, main: path.dirname(commonDir) } : undefined;
}

/** The top folder of the repo or worktree that `dir` is in, or undefined. */
export function repoTop(dir: string): string | undefined {
  for (let d = path.resolve(dir); ; ) {
    if (statSync(path.join(d, '.git'), { throwIfNoEntry: false })) return d;
    const up = path.dirname(d);
    if (up === d) return undefined;
    d = up;
  }
}

/** The repo folder `dir` works for: a worktree's main folder, from anywhere inside it, else `dir` itself. */
export function repoFolderOf(dir: string): string {
  const top = repoTop(dir);
  return (top !== undefined ? linkedWorktree(top)?.main : undefined) ?? dir;
}

/** The repo folder name for `cwd` when cwd sits directly in the workspace root, or is in a worktree of such a repo. */
export function repoNameIn(workspaceRoot: string, cwd: string): string | undefined {
  let real = cwd;
  try {
    real = realpathSync.native(repoFolderOf(cwd));
  } catch {
    return undefined;
  }
  return sameFolder(path.dirname(real), workspaceRoot) ? path.basename(real) : undefined;
}
