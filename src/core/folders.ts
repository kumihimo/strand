import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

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

/** The network says the server is not there. Asking for the parents too would only wait for it again. */
const AWAY = new Set(['ENETUNREACH', 'ENETDOWN', 'EHOSTUNREACH', 'EHOSTDOWN', 'ETIMEDOUT']);

/**
 * The one name of a folder that has several: links are followed, and a short Windows name (`C:\Users\RUNNER~1`) becomes
 * the long one git reports. For what is not there, such as a deleted worktree or a new file: the real path of the
 * nearest parent that is, with the rest as written. A drive's root may be closed to the user and a folder in it open, so
 * any other error goes on to the parent. For comparing only: show and store a path as it was given.
 */
export function realFolder(x: string, p: typeof path.posix = rulesFor(x)): string {
  const full = p.resolve(x);
  for (let dir = full, rest = ''; ; ) {
    try {
      return p.join(realpathSync.native(dir), rest);
    } catch (e) {
      const up = p.dirname(dir);
      if (up === dir || AWAY.has((e as NodeJS.ErrnoException).code ?? '')) return full;
      rest = p.join(p.basename(dir), rest);
      dir = up;
    }
  }
}

/** Gives a folder the text it is compared by. */
type Key = (x: string, p?: typeof path.posix) => string;

/** A text that is the same for every way to write one folder: its real path, in lower case under Windows rules. */
export const folderKey: Key = (x, p = rulesFor(x)) => {
  const real = realFolder(x, p);
  return p === path.win32 ? real.toLowerCase() : real;
};

/** The text of a folder as it is written, with nothing looked up. */
const writtenKey: Key = (x, p = rulesFor(x)) => (p === path.win32 ? p.resolve(x).toLowerCase() : p.resolve(x));

/** `folderKey` that looks each folder up once, for one hook call: a network folder that is away can take seconds each time. */
export function folderKeys(): Key {
  const seen = new Map<string, string>();
  return (x, p = rulesFor(x)) => {
    const id = `${p.sep}${x}`;
    const key = seen.get(id) ?? folderKey(x, p);
    seen.set(id, key);
    return key;
  };
}

/** True when two paths name the same folder, however each is written and whether or not it is there. */
export function sameFolder(a: string, b: string, platform: NodeJS.Platform = process.platform, key: Key = folderKey): boolean {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return key(a, p) === key(b, p);
}

/** True when `child` is the folder `parent` or lies in it. Links are followed; Windows paths ignore case. */
export function insideFolder(child: string, parent: string, key: Key = folderKey): boolean {
  const p = rulesFor(parent);
  const rel = p.relative(key(parent, p), key(child, p));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

/** `insideFolder` by the text alone: true too for what a link in `parent` leads out of it. */
export const writtenInside = (child: string, parent: string): boolean => insideFolder(child, parent, writtenKey);

/** An absolute folder that is no whole drive or disk. */
export function isBelowRoot(dir: string): boolean {
  const p = rulesFor(dir);
  return p.isAbsolute(dir) && p.dirname(p.resolve(dir)) !== p.resolve(dir);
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
