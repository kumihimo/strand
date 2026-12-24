// Makes, reads and removes a bead's git worktree with plain `git worktree` (ADR 0043). worktree.ts says where it is.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import type { ListedBead } from './bd.ts';
import { bindingsFor, retryRename } from './binding.ts';
import { ToolMissingError, pidAlive, run, type RunOptions, type RunResult } from './exec.ts';
import { insideFolder, linkedWorktree, repoFolderOf, sameFolder } from './folders.ts';
import { branchOpen, defaultRemoteBranch } from './gitfacts.ts';
import { SILENT_MS, sessionsIn } from './presence.ts';
import { lastHeard, liveSessions } from './sessions.ts';
import { stateDir } from './state.ts';
import { runTool } from './vendor.ts';
import { beadOfWorktree, isWorktreePlace, worktreesRoot, type Place } from './worktree.ts';
import { sentence } from './names.ts';

/** A checkout of a large repo, its LFS files and a post-checkout hook can take minutes. */
const ADD_MS = 10 * 60_000;
const FETCH_MS = 60_000;
const READ_MS = 15_000;

/** Nothing here has a terminal, so git and its credential helper must fail rather than ask. */
const NO_PROMPT = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

/**
 * The engineer's own git from PATH, else the bundled one. These commands reach the remote, check files out and run
 * the repo's hooks, which want that git's credential helper, LFS and shell. Every other git call reads, with runTool.
 */
async function ownGit(args: string[], opts: RunOptions): Promise<RunResult> {
  const o = { ...opts, env: { ...NO_PROMPT, ...opts.env } };
  try {
    return await run('git', args, o);
  } catch (e) {
    if (e instanceof ToolMissingError) return runTool('git', args, o);
    throw e;
  }
}

/** The output of a git command that only reads, or undefined when it fails. */
async function read(dir: string, args: string[]): Promise<string | undefined> {
  try {
    const r = await runTool('git', args, { cwd: dir, timeoutMs: READ_MS, env: { GIT_OPTIONAL_LOCKS: '0' } });
    return r.code === 0 ? r.stdout.trim() : undefined;
  } catch {
    return undefined;
  }
}

const has = async (dir: string, ref: string): Promise<boolean> => (await read(dir, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])) !== undefined;

/** The last line of git's error, which says what went wrong. */
const why = (r: RunResult): string => (r.stderr.trim() || r.stdout.trim()).split(/\r?\n/).findLast((l) => /^(fatal|error)/.test(l)) ?? `exit ${r.code}`;

const quoted = (dir: string): string => `"${dir}"`;

/** Refuse a folder that is in the way of the worktree. True when the bead's worktree is already there. */
function ready(repoDir: string, dir: string): boolean {
  if (!existsSync(dir)) return false;
  const link = linkedWorktree(dir);
  if (!link) {
    if (readdirSync(dir).length === 0) return false; // git fills an empty folder
    throw new Error(`${dir} is in the way: it is not a git worktree. Move it away and try again.`);
  }
  if (!sameFolder(link.main, repoFolderOf(repoDir))) {
    throw new Error(`${dir} is a worktree of ${link.main}, not of ${repoDir}. If the repo folder moved, run git worktree repair ${quoted(dir)} in it; else remove the worktree.`);
  }
  if (!existsSync(link.gitDir)) throw new Error(`Git no longer knows the worktree ${dir}. Move it away and try again.`);
  if (halfMade(link.gitDir)) {
    throw new Error(`${dir} is still being made, or was left half made. If nothing is making it, run git worktree remove -f -f ${quoted(dir)} in ${repoDir} and try again.`);
  }
  return true;
}

/** git locks a worktree with the word "initializing" until its files are there. */
const halfMade = (gitDir: string): boolean => /^initializing/.test(lockReason(gitDir) ?? '');

function textOf(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return undefined;
  }
}

const lockReason = (gitDir: string): string | undefined => textOf(join(gitDir, 'locked'));

/** The branches checked out in the repo's other working folders, and where. */
async function checkedOut(repoDir: string, dir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  for (const block of ((await read(repoDir, ['worktree', 'list', '--porcelain'])) ?? '').split(/\r?\n\r?\n/)) {
    const at = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (at && branch && !sameFolder(at, dir)) out.set(branch, at);
  }
  return out;
}

/** Which commit the new worktree starts at: the bead's branch when it has one, else the remote's default branch, detached. */
async function startArgs(repoDir: string, dir: string, branches: readonly string[], warn: (line: string) => void): Promise<string[]> {
  const local: string[] = [];
  for (const b of branches) if (await has(repoDir, `refs/heads/${b}`)) local.push(b);
  let pick = local.at(-1);
  for (const b of local) {
    if (!(await branchOpen(repoDir, b))) continue;
    pick = b;
    break;
  }
  if (pick !== undefined) {
    const by = (await checkedOut(repoDir, dir)).get(pick);
    if (by === undefined) return [dir, pick];
    if (sameFolder(by, repoFolderOf(repoDir))) {
      const trunk = (await defaultRemoteBranch(repoDir)).replace(/^origin\//, '');
      throw new Error(`Branch ${pick} is checked out in the repo folder ${by}, and Git allows a branch in one folder only. Run git switch ${trunk} there, then try again.`);
    }
    // git allows a branch in one worktree only: a session of an epic resumes here while its child has the branch.
    warn(`warning: Branch ${pick} is checked out in ${by}, so this worktree starts at its last commit, on no branch.`);
    return ['--detach', dir, `refs/heads/${pick}`];
  }
  for (const b of branches) if (await has(repoDir, `refs/remotes/origin/${b}`)) return ['--track', '-b', b, dir, `origin/${b}`];
  let base = await defaultRemoteBranch(repoDir);
  if (!(await has(repoDir, `refs/remotes/${base}`))) {
    // A repo made with `git init` and `git remote add` does not know its remote's default branch: ask once.
    await ownGit(['remote', 'set-head', 'origin', '--auto'], { cwd: repoDir, timeoutMs: FETCH_MS }).catch(() => undefined);
    base = await defaultRemoteBranch(repoDir);
    if (!(await has(repoDir, `refs/remotes/${base}`))) {
      throw new Error(`${repoDir} has no ${base} to start a worktree from. Push its default branch to origin, then run git remote set-head origin --auto.`);
    }
  }
  return ['--detach', dir, `refs/remotes/${base}`];
}

/**
 * Make the bead's worktree at `dir` unless it is there. One that was deleted is made again in the same place, on the
 * bead's branch. True when it was made. Throws a line for the engineer when it cannot be.
 */
export async function ensureWorktree(repoDir: string, dir: string, branches: readonly string[], warn: (line: string) => void): Promise<boolean> {
  // A checkout of a bare repo or a submodule keeps its git folder elsewhere: its worktrees could not be told apart from repos.
  if (statSync(join(repoDir, '.git'), { throwIfNoEntry: false })?.isFile() && !linkedWorktree(repoDir)) {
    throw new Error(`${repoDir} is a submodule or a checkout of a bare repo, which worktree mode does not support. Clone the repo into the workspace.`);
  }
  if (ready(repoDir, dir)) return false;
  if (existsSync(join(dirname(dir), '.git'))) throw new Error(`${dirname(dir)} is a Git repo, so worktrees cannot go there. Rename that folder.`);
  const fetched = await ownGit(['fetch', '--quiet', 'origin'], { cwd: repoDir, timeoutMs: FETCH_MS }).then(
    (r) => (r.code === 0 ? undefined : why(r)),
    (e: Error) => e.message,
  );
  if (fetched !== undefined) warn(`warning: Git could not fetch origin, so the worktree starts from what was fetched last: ${fetched}`);
  const start = await startArgs(repoDir, dir, branches, warn);
  mkdirSync(dirname(dir), { recursive: true });
  // The folder is gone but git still lists it: `remove` clears that entry only, where `prune` would clear every one.
  if (!existsSync(dir)) await forget(repoDir, dir);
  const r = await ownGit(['worktree', 'add', ...start], { cwd: repoDir, timeoutMs: ADD_MS });
  if (r.code === 0) return true;
  // git exits non-zero for a post-checkout hook that failed, after the worktree is complete.
  const link = linkedWorktree(dir);
  if (!link || lockReason(link.gitDir) !== undefined || !(await has(dir, 'HEAD'))) throw new Error(`Git could not make the worktree ${dir}. ${sentence(why(r))}`);
  warn(`warning: The worktree is made, but the repo's post-checkout hook failed (exit ${r.code}).`);
  return true;
}

/** The checked-out branch: its name, `null` for a detached HEAD, undefined when git cannot say. During a rebase, the branch being rebased. */
export async function currentBranch(dir: string): Promise<string | null | undefined> {
  const name = await read(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (name) return name;
  const gitDir = await read(dir, ['rev-parse', '--absolute-git-dir']);
  if (!gitDir) return undefined;
  for (const state of ['rebase-merge', 'rebase-apply']) {
    const head = textOf(join(gitDir, state, 'head-name'))?.replace(/^refs\/heads\//, '');
    if (head && head !== 'detached HEAD') return head;
  }
  return null;
}

/** `git push` of one branch to origin under its own name, from the bead's worktree. */
export async function gitPush(dir: string, branch: string): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const r = await ownGit(['push', '-u', 'origin', `${ref}:${ref}`], { cwd: dir, timeoutMs: ADD_MS });
  if (r.code !== 0) throw new Error(`Git could not push. ${sentence(why(r))}`);
}

const BUSY = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'];

/** Every commit of HEAD is on the remote, or merging it into the default branch would change nothing (a squash merge). */
async function nothingUnpushed(dir: string): Promise<boolean> {
  const ahead = await read(dir, ['rev-list', '--max-count=1', 'HEAD', '--not', '--remotes=origin']);
  if (ahead === undefined) return false;
  if (ahead === '') return true;
  const base = `refs/remotes/${await defaultRemoteBranch(dir)}`;
  const merged = await read(dir, ['merge-tree', '--write-tree', base, 'HEAD']);
  return merged !== undefined && merged === (await read(dir, ['rev-parse', `${base}^{tree}`]));
}

/** The session that is in the worktree or works its bead, or undefined. One that fell silent long ago crashed and does not count. */
function liveSession(trackerDir: string, id: string, dir: string): string | undefined {
  const [present] = sessionsIn(trackerDir, dir);
  if (present) return present;
  const bound = new Set(bindingsFor(trackerDir, id).map((b) => b.sessionId));
  return liveSessions(trackerDir).find(
    (e) =>
      (e.beadId === id || bound.has(e.sessionId) || (e.cwd !== undefined && insideFolder(e.cwd, dir))) &&
      Date.now() - (lastHeard(trackerDir, e.sessionId) ?? Date.now()) < SILENT_MS,
  )?.sessionId;
}

/** What git status says: changes that would be lost, and the ignored files and folders (a folder ends in `/`). */
async function statusOf(dir: string): Promise<{ dirty: boolean; ignored: string[] } | undefined> {
  const out = await read(dir, ['status', '--porcelain', '-z', '--untracked-files=normal', '--ignored=traditional']);
  if (out === undefined) return undefined;
  const all = out.split('\0').filter(Boolean);
  const ignored = all.filter((e) => e.startsWith('!! ')).map((e) => e.slice(3));
  return { dirty: ignored.length < all.length, ignored };
}

/** Ignored files a person writes: settings and secrets of this PC. */
const HAND_MADE = /^\.env(rc|\..+)?$|\.local$/i;

/** Ignored files and folders that a build, an install or the OS makes again. */
const MADE_AGAIN =
  /^(node_modules|dist|build|out|target|bin|obj|coverage|\.venv|venv|__pycache__|\.next|\.nuxt|\.turbo|\.cache|\.parcel-cache|\.gradle|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.vite|\.DS_Store|Thumbs\.db)$|\.(log|pyc|tsbuildinfo)$/i;

const lastPart = (p: string): string => p.replace(/\/$/, '').split('/').pop()!;

/** The repo folder has this file with the same content. False when either cannot be read as a file. */
function sameInRepo(dir: string, main: string, file: string): boolean {
  try {
    return readFileSync(join(dir, file)).equals(readFileSync(join(main, file)));
  } catch {
    return false;
  }
}

/**
 * What would be lost with the ignored files and everything in the ignored folders, as a reason to keep the worktree: a git
 * repo, whose commits are in no other place Strand knows, or a hand-made file that the repo folder has no copy of. A
 * folder that an install or a build makes is searched for repos only. Links are not followed.
 */
async function lostWithIgnored(dir: string, main: string, ignored: string[]): Promise<string | undefined> {
  const mine = (at: string): boolean => HAND_MADE.test(lastPart(at)) && !sameInRepo(dir, main, at);
  const todo: { at: string; made: boolean }[] = [];
  /** One entry: a folder is walked later, a hand-made name is the answer. */
  const visit = (at: string, folder: boolean, made: boolean): string | undefined => {
    if (!made && mine(at)) return `it has ${at}, which git ignores and the repo folder has no copy of`;
    if (folder) todo.push({ at, made: made || MADE_AGAIN.test(lastPart(at)) });
    return undefined;
  };
  for (const f of ignored) {
    const found = visit(f.replace(/\/$/, ''), f.endsWith('/'), false);
    if (found) return found;
  }
  for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
    const { at, made } = next;
    const entries = await readdir(join(dir, at), { withFileTypes: true });
    const names = new Set(entries.map((e) => e.name));
    if (names.has('.git') || (names.has('HEAD') && names.has('objects') && names.has('refs'))) return `there is a git repo in ${at}, which git ignores`;
    for (const e of entries) {
      const found = visit(`${at}/${e.name}`, e.isDirectory(), made);
      if (found) return found;
    }
  }
  return undefined;
}

/** A file git was told not to look at (skip-worktree, assume-unchanged) that is on disk: git status is silent about its edits. */
async function unwatched(dir: string): Promise<string | undefined> {
  const out = await read(dir, ['ls-files', '-v', '-z']);
  if (out === undefined) return 'its index';
  // `S` is skip-worktree and a lower-case letter assume-unchanged. A sparse checkout marks files that are not on disk.
  return out.split('\0').find((l) => /^(S|[a-z]) /.test(l) && existsSync(join(dir, l.slice(2))))?.slice(2);
}

/** Why the worktree cannot be removed now, or undefined when nothing in it would be lost. Anything unclear keeps it. */
export async function keepReason(trackerDir: string, id: string, dir: string): Promise<string | undefined> {
  const link = linkedWorktree(dir);
  if (!link || !existsSync(link.gitDir) || !existsSync(link.main)) return 'it is not a worktree git knows';
  const session = liveSession(trackerDir, id, dir);
  if (session) return `session ${session.slice(0, 8)} is live`;
  if (lockReason(link.gitDir) !== undefined) return 'it is locked';
  if (BUSY.some((f) => existsSync(join(link.gitDir, f)))) return 'a merge, rebase or bisect is not finished';
  if (existsSync(join(link.gitDir, 'modules'))) return 'it has submodules';
  const status = await statusOf(dir);
  if (status === undefined) return 'git cannot read it';
  if (status.dirty) return 'it has uncommitted changes';
  const hidden = await unwatched(dir);
  if (hidden !== undefined) return `git was told not to look at changes in ${hidden}`;
  try {
    const lost = await lostWithIgnored(dir, link.main, status.ignored);
    if (lost !== undefined) return lost;
  } catch {
    return 'its ignored folders cannot be read';
  }
  return (await nothingUnpushed(dir)) ? undefined : 'it has commits that are not on the remote';
}

/**
 * What git knows of the worktree at `dir`, also when that folder is gone: `admin` is its own part of the repo
 * (`.git/worktrees/<name>`), `at` the folder as git writes it.
 */
async function known(repoDir: string, dir: string): Promise<{ admin: string; at: string } | undefined> {
  const common = await read(repoDir, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const root = common === undefined ? undefined : join(common, 'worktrees');
  if (!root || !existsSync(root)) return undefined;
  for (const name of readdirSync(root)) {
    const admin = join(root, name);
    const file = textOf(join(admin, 'gitdir'));
    if (!file) continue;
    const at = dirname(resolve(admin, file)); // relative with git's worktree.useRelativePaths
    if (sameFolder(at, dir)) return { admin, at };
  }
  return undefined;
}

/** HEAD is on a branch that has no commit, as after `git switch --orphan`. (`.invalid` is what a reftable repo keeps in the file.) */
async function noCommitYet(repoDir: string, admin: string): Promise<boolean> {
  const ref = /^ref: (.+)$/.exec(textOf(join(admin, 'HEAD')) ?? '')?.[1];
  return ref !== undefined && ref !== 'refs/heads/.invalid' && !(await has(repoDir, ref));
}

/** The commits of the HEAD reflog, read from its file: git shows no reflog of a HEAD without a commit. */
function reflogFile(admin: string): string[] {
  const lines = (textOf(join(admin, 'logs', 'HEAD')) ?? '').split(/\r?\n/);
  return lines.flatMap((l) => l.split(' ', 2)).filter((c) => /^[0-9a-f]{40,}$/.test(c) && !/^0+$/.test(c));
}

/** Where commits go that a removed worktree had and no branch has. */
const SAVED = 'refs/strand';

/**
 * Give the commits that only this worktree's HEAD reflog knows a ref in the repo: git deletes that reflog with the
 * worktree. An amend and a rebase leave such commits too, so keeping the folder for them would keep nearly all of them.
 * One ref for each line of them, `refs/strand/<worktree>/<commit>`. Returns how many; throws when it cannot be done.
 */
async function saveCommits(repoDir: string, dir: string, admin: string): Promise<number> {
  const must = async (args: string[], input?: string): Promise<string[]> => {
    const r = await runTool('git', args, { cwd: repoDir, timeoutMs: READ_MS, input });
    if (r.code !== 0) throw new Error(why(r));
    return r.stdout.split(/\r?\n/).filter(Boolean);
  };
  const head = `worktrees/${basename(admin)}/HEAD`;
  const seen = (await noCommitYet(repoDir, admin))
    ? reflogFile(admin)
    : [...(await must(['rev-parse', '--verify', `${head}^{commit}`])), ...(await must(['reflog', 'show', '--format=%H', head, '--']))];
  if (seen.length === 0) return 0;
  // The commits come on stdin: a long reflog does not fit on a Windows command line. An older git takes no options there.
  const others = ['--not', '--branches', '--tags', '--remotes', `--glob=${SAVED}`];
  const alone = (await must(['rev-list', '--parents', '--stdin', ...others], `${[...new Set(seen)].join('\n')}\n`)).map((l) => l.split(' '));
  const parents = new Set(alone.flatMap(([, ...p]) => p));
  const tips = alone.map(([c]) => c!).filter((c) => !parents.has(c));
  for (const c of tips) await must(['update-ref', '-m', `kept from worktree ${basename(dir)}`, `${SAVED}/${basename(dir)}/${c.slice(0, 12)}`, c]);
  return tips.length;
}

/** Let git forget a worktree whose folder is not there, with its commits saved first. */
async function forget(repoDir: string, dir: string): Promise<number> {
  const w = await known(repoDir, dir);
  if (w === undefined) return 0;
  const saved = await saveCommits(repoDir, dir, w.admin);
  // By git's own name for it: git compares the text when the folder is not there to look at.
  const r = await ownGit(['worktree', 'remove', '--', w.at], { cwd: repoDir, timeoutMs: READ_MS });
  if (r.code !== 0 && (await known(repoDir, dir)) !== undefined) throw new Error(why(r));
  return saved;
}

/** Folders moved aside to be deleted, with the pid of the run that does it. The dot keeps them from being a bead's place. */
const TRASH = '.removed-';

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

type Removal = { reason: string } | { saved: number; ignored: string[] } | undefined;

/**
 * Move the folder aside first: Windows refuses that while any file in it is open, so a worktree in use stays whole
 * instead of being half deleted. Look again then, for a session or a change that came in between, and move it back for
 * one. git then drops its entry for the missing folder. The branch stays. Undefined: another run removed it.
 */
async function remove(trackerDir: string, id: string, dir: string): Promise<Removal> {
  const main = linkedWorktree(dir)?.main;
  const ignored = (await statusOf(dir))?.ignored.filter((f) => !MADE_AGAIN.test(lastPart(f)));
  if (main === undefined || ignored === undefined) return existsSync(dir) ? { reason: 'git cannot read it' } : undefined;
  const aside = join(dirname(dir), `${TRASH}${basename(dir)}-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    retryRename(dir, aside);
  } catch (e) {
    if (!existsSync(dir)) return undefined;
    return { reason: `a file in it is in use (${(e as NodeJS.ErrnoException).code ?? 'unknown'})` };
  }
  try {
    const session = liveSession(trackerDir, id, dir);
    if (session) throw new Error(`session ${session.slice(0, 8)} is live`);
    if ((await statusOf(aside))?.dirty !== false) throw new Error('it has uncommitted changes');
    if ((await known(main, dir)) === undefined) throw new Error('git does not list it');
    const saved = await forget(main, dir);
    await deleteAside(aside);
    return { saved, ignored };
  } catch (e) {
    try {
      retryRename(aside, dir);
      return { reason: message(e) };
    } catch {
      // Something took its place. Its new name is no trash name, so nothing deletes it.
      const kept = aside.replace(TRASH, '.kept-');
      retryRename(aside, kept);
      return { reason: `${message(e)}; it is now at ${kept}` };
    }
  }
}

/** Delete a folder moved aside. One with a file still held stays for a later run. */
async function deleteAside(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
}

/**
 * Finish what a run that died left under a trash name. While git still knows the folder, that run had not looked a last
 * time: move it back. After that only the deleting was left. A run that still goes on may want its folder itself.
 */
async function emptyTrash(root: string): Promise<void> {
  for (const n of readdirSync(root)) {
    const [, name, pid] = (n.startsWith(TRASH) ? /^(.+)-(\d+)-[0-9a-f]{8}$/.exec(n.slice(TRASH.length)) : null) ?? [];
    if (name === undefined || Number(pid) === process.pid || pidAlive(Number(pid))) continue;
    const aside = join(root, n);
    const link = linkedWorktree(aside);
    if (!link || !existsSync(link.gitDir)) await deleteAside(aside);
    else if (!existsSync(join(root, name))) {
      try {
        retryRename(aside, join(root, name));
      } catch {
        // in use: a later run tries again
      }
    }
  }
}

/** The worktree folders on disk, by name. */
export function worktreesIn(workspaceRoot: string): string[] {
  const root = worktreesRoot(workspaceRoot);
  if (!statSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(root, e.name))
    .filter((dir) => isWorktreePlace(workspaceRoot, dir))
    .sort();
}

export type Swept = {
  /** `saved`: commits given a ref under refs/strand. `ignored`: ignored files that went with it, but for the ones a build makes. */
  removed: { dir: string; saved: number; ignored: string[] }[];
  kept: { dir: string; reason: string }[];
};

/** SessionStart runs the archive with no output, so what went is written down too: one JSON line for each worktree. */
function logRemoved(trackerDir: string, removed: Swept['removed'][number]): void {
  try {
    const file = stateDir(trackerDir, 'worktrees-removed.log');
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), ...removed })}\n`);
  } catch {
    // The worktree is gone already, and the sweep goes on.
  }
}

/** Fetch the repos that have worktrees, then remove the worktree of every closed bead when nothing in it would be lost. */
export async function sweepWorktrees(p: Place, beads: ReadonlyMap<string, Pick<ListedBead, 'status'>>): Promise<Swept> {
  const out: Swept = { removed: [], kept: [] };
  const dirs = worktreesIn(p.workspaceRoot);
  // Nothing else fetches here, as GitButler does in its mode: without this a merged PR would not close its bead.
  for (const repo of new Set(dirs.map((d) => linkedWorktree(d)?.main))) {
    if (repo !== undefined && existsSync(repo)) await ownGit(['fetch', '--quiet', 'origin'], { cwd: repo, timeoutMs: FETCH_MS }).catch(() => undefined);
  }
  for (const dir of dirs) {
    const id = beadOfWorktree(p, dir, beads);
    if (id === undefined || beads.get(id)?.status !== 'closed') continue;
    if (!linkedWorktree(dir)) continue; // not Strand's, or another run is removing it
    const reason = await keepReason(p.trackerDir, id, dir);
    const r = reason === undefined ? await remove(p.trackerDir, id, dir) : { reason };
    if (r && 'reason' in r) {
      if (existsSync(dir)) out.kept.push({ dir, reason: r.reason });
    } else if (r) {
      out.removed.push({ dir, ...r });
      logRemoved(p.trackerDir, { dir, ...r });
    }
  }
  const root = worktreesRoot(p.workspaceRoot);
  if (existsSync(root)) await emptyTrash(root);
  return out;
}
