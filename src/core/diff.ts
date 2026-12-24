// The git diff of a bead's work, for the cockpit's Diff tab (ADR 0042). Strand writes nothing to the repo, its index
// or its objects. git itself still can, as in `git status`: a clean filter from the repo's config runs and may write
// (Git LFS does), and an index that is already split gets a new time on its shared part. Plumbing commands and explicit
// flags, so no other setting changes the output or names a program to run. The UI imports types from here, never code.
import { copyFile, mkdtemp, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { OutputLimitError, type RunResult } from './exec.ts';
import { defaultRemoteBranch } from './gitfacts.ts';
import { beadBranch } from './naming.ts';
import { runTool } from './vendor.ts';
import { sentence } from './names.ts';

export const DIFF_KINDS = ['branch', 'uncommitted'] as const;
export type DiffKind = (typeof DIFF_KINDS)[number];

export type DiffStatus = 'added' | 'deleted' | 'modified' | 'renamed' | 'type' | 'conflict';

export type DiffFile = {
  path: string;
  /** The old path of a renamed file. */
  from?: string;
  status: DiffStatus;
  /** Lines added and removed. Absent for a binary file, and when they were not counted. */
  added?: number;
  removed?: number;
  binary?: true;
  /** The file's own part of the patch. Absent when there is no text to show or it is too large. */
  patch?: string;
  /** This file alone is over the per-file limits. */
  tooLarge?: true;
  /** The file mode changed (the executable bit). */
  modeChanged?: true;
};

export type BeadDiff =
  /** Nothing to show, and why. `others` as below. */
  | { state: 'none'; message: string; others?: string[] }
  | {
      state: 'diff';
      repo: string;
      /** Branch only: the branch shown, what it is compared with, and the bead's other branches. */
      branch?: string;
      base?: string;
      others?: string[];
      /** Uncommitted only: these are the changes in the bead's own worktree, which no other bead shares (ADR 0043). */
      own?: true;
      /** At most `files` of DIFF_LIMITS; `total` counts them all. */
      files: DiffFile[];
      total: number;
      /** The whole diff is over the limits: no file has a patch. */
      tooLarge?: true;
    };

export type DiffLimits = {
  /** Characters git may print before it is stopped. */
  output: number;
  /** Files listed at all. */
  files: number;
  /** Files, changed lines and patch characters in a diff that is shown. */
  shownFiles: number;
  lines: number;
  chars: number;
  /** The same for one file, and its longest line (minified files). */
  fileLines: number;
  fileChars: number;
  lineChars: number;
};

export const DIFF_LIMITS: DiffLimits = {
  output: 8_000_000,
  files: 1000,
  shownFiles: 300,
  lines: 20_000,
  chars: 2_000_000,
  fileLines: 3000,
  fileChars: 300_000,
  lineChars: 5000,
};

const TIMEOUT_MS = 20_000;

/** git ran and refused, or did not answer. */
export class DiffError extends Error {
  constructor(why: string) {
    super(`Git could not read the changes. ${sentence(why)}`);
    this.name = 'DiffError';
  }
}

// GIT_OPTIONAL_LOCKS=0: never refresh the index on the side. GIT_NO_LAZY_FETCH: a partial clone fetches nothing.
// LC_ALL=C: git's messages are matched in English.
const ENV = { LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' };
const CONFIG = [
  // Both can start a program: fsmonitor, and the post-index-change hook when the copy of the index is written.
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  // A split index would write its shared part into the repo.
  ['core.splitIndex', 'false'],
  ['core.untrackedCache', 'false'],
  ['core.quotePath', 'true'],
  ['core.safecrlf', 'false'],
  ['diff.suppressBlankEmpty', 'false'],
].flatMap(([k, v]) => ['-c', `${k}=${v}`]);

type GitOptions = { input?: string; env?: Record<string, string>; maxOutput?: number; encoding?: 'latin1' };

/** Run git in `dir`. Any exit code is returned; a git that cannot start or times out is a DiffError. */
async function git(dir: string, args: string[], o: GitOptions = {}): Promise<RunResult> {
  try {
    return await runTool('git', [...CONFIG, ...args], { cwd: dir, timeoutMs: TIMEOUT_MS, input: o.input, maxOutput: o.maxOutput, encoding: o.encoding, env: { ...ENV, ...o.env } });
  } catch (e) {
    if (e instanceof OutputLimitError) throw e;
    throw new DiffError(e instanceof Error ? e.message : String(e));
  }
}

/** `git`, or a DiffError when it refuses. */
export async function gitOk(dir: string, args: string[], o: GitOptions = {}): Promise<string> {
  const r = await git(dir, args, o);
  if (r.code !== 0) throw new DiffError(reason(r.stderr) ?? `git ${args[0]} exited ${r.code}`);
  return r.stdout;
}

/** The first line of git's stderr that is not a warning or a hint (autocrlf warns there). */
function reason(stderr: string): string | undefined {
  return stderr.split(/\r?\n/).find((l) => l.trim() !== '' && !/^(warning|hint):/.test(l));
}

/** The commit an exact ref names. `show-ref --verify` takes a full ref only, so a name is never read as an option or an expression. */
async function commitOf(dir: string, ref: string): Promise<string | undefined> {
  const r = await git(dir, ['show-ref', '--verify', '--hash', '--', ref]);
  const oid = r.stdout.trim();
  return r.code === 0 && /^[0-9a-f]{40,64}$/.test(oid) ? oid : undefined;
}

const PATCH_FLAGS = [
  '-r',
  '-z',
  '--raw',
  '--numstat',
  '--no-abbrev',
  '-M',
  '-l1000',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--submodule=short',
  // A changed submodule shows as its new commit; its own folder is not read.
  '--ignore-submodules=dirty',
];

const STATUS: Record<string, DiffStatus> = { A: 'added', D: 'deleted', M: 'modified', R: 'renamed', T: 'type', U: 'conflict' };

const ESCAPES: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };

/** A name as git writes it in a patch: in double quotes with C escapes when it has unusual characters (core.quotePath=true). */
function unquote(name: string): string {
  if (!name.startsWith('"')) return name;
  const latin1 = name.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, e: string) => (e.length === 3 ? String.fromCharCode(parseInt(e, 8)) : (ESCAPES[e] ?? e)));
  return Buffer.from(latin1, 'latin1').toString('utf8');
}

/** The new path of one part of a patch. */
function partPath(part: string): string | undefined {
  const head = part.split('\n@@ ', 1)[0]!.split('\n');
  const renamed = head.find((l) => l.startsWith('rename to '));
  if (renamed) return unquote(renamed.slice('rename to '.length));
  // Not renamed: `a/<name> b/<name>`, the same name twice, so the space in the middle parts them.
  const both = head[0]!.slice('diff --git '.length);
  const half = (both.length - 1) / 2;
  return both[half] === ' ' ? unquote(both.slice(half + 1)).slice('b/'.length) : undefined;
}

/** Read `--raw --numstat -z`, and the patch after it when there is one. */
export function parseDiff(out: string): DiffFile[] {
  let at = 0;
  const field = () => {
    const end = out.indexOf('\0', at);
    const f = end < 0 ? out.slice(at) : out.slice(at, end);
    at = end < 0 ? out.length : end + 1;
    return f;
  };
  const files: DiffFile[] = [];
  const byPath = new Map<string, DiffFile>();
  while (out[at] === ':') {
    const [oldMode, newMode, , , letters] = field().slice(1).split(' ');
    const letter = letters?.[0] ?? 'M';
    const first = field();
    const name = letter === 'R' ? field() : first;
    let f = byPath.get(name);
    if (!f) {
      f = { path: name, status: STATUS[letter] ?? 'modified' };
      if (letter === 'R') f.from = first;
      if ((letter === 'M' || letter === 'R') && oldMode !== newMode) f.modeChanged = true;
      byPath.set(name, f);
      files.push(f);
    }
  }
  for (;;) {
    const m = /^(\d+|-)\t(\d+|-)\t/.exec(out.slice(at, at + 40));
    if (!m) break;
    at += m[0].length;
    let name = field();
    if (name === '') {
      field();
      name = field();
    }
    const f = byPath.get(name);
    if (!f) continue;
    if (m[1] === '-') f.binary = true;
    else {
      f.added = Number(m[1]);
      f.removed = Number(m[2]);
    }
  }
  // A content line always starts with a space, + or -, so only a header can start a part. A part goes to its file by
  // name: git leaves out the part of some conflicts. A type change (a file that became a link) has two, a delete and a create.
  const parts = `\n${out.slice(at).replace(/^\0/, '')}`.split(/\n(?=diff --git |\* Unmerged path )/).filter((p) => p.startsWith('diff --git '));
  for (const p of parts) {
    const f = byPath.get(partPath(p) ?? '');
    if (f && p.includes('\n@@ ')) f.patch = `${f.patch ?? ''}${p.endsWith('\n') ? p : `${p}\n`}`;
  }
  return files;
}

const hasLongLine = (patch: string, max: number): boolean => patch.length > max && patch.split('\n').some((l) => l.length > max);

/** The files with their names and counts only. */
const listed = (files: DiffFile[]): DiffFile[] => files.map(({ patch: _, tooLarge: __, ...f }) => f);

/** Drop the patches that are too large to show, one file at a time and then as a whole. */
export function applyLimits(files: DiffFile[], l: DiffLimits): { files: DiffFile[]; total: number; tooLarge?: true } {
  const kept = files.map((f): DiffFile => {
    if (f.patch === undefined) return f;
    const lines = (f.added ?? 0) + (f.removed ?? 0);
    if (lines <= l.fileLines && f.patch.length <= l.fileChars && !hasLongLine(f.patch, l.lineChars)) return f;
    const { patch: _, ...rest } = f;
    return { ...rest, tooLarge: true };
  });
  const shown = kept.filter((f) => f.patch !== undefined);
  const lines = shown.reduce((n, f) => n + (f.added ?? 0) + (f.removed ?? 0), 0);
  const chars = shown.reduce((n, f) => n + f.patch!.length, 0);
  if (kept.length <= l.shownFiles && lines <= l.lines && chars <= l.chars) return { files: kept, total: kept.length };
  return { files: listed(kept.slice(0, l.files)), total: kept.length, tooLarge: true };
}

/** Run one diff command. When its patch is over the output limit, run it again for the list and the counts only. */
async function readDiff(dir: string, command: string[], commits: string[], l: DiffLimits, env?: Record<string, string>) {
  const read = async (patch: string[]) => parseDiff(await gitOk(dir, [...command, ...PATCH_FLAGS, ...patch, ...commits, '--'], { env, maxOutput: l.output }));
  try {
    return applyLimits(await read(['-p', '--unified=3']), l);
  } catch (e) {
    if (!(e instanceof OutputLimitError)) throw e;
  }
  try {
    const { files, total } = applyLimits(await read([]), l);
    return { files, total, tooLarge: true as const };
  } catch (e) {
    if (e instanceof OutputLimitError) throw new DiffError('it is too large even to list');
    throw e;
  }
}

const none = (message: string, others: string[] = []): BeadDiff => ({ state: 'none', message, ...(others.length ? { others } : {}) });

/** The branch's commit, here or on origin, and whether it has commits that are not on `base`. The one here wins unless only origin's has. */
async function tipOf(dir: string, branch: string, base: string): Promise<{ tip?: string; work: boolean }> {
  const tips: string[] = [];
  for (const ref of [`refs/heads/${branch}`, `refs/remotes/origin/${branch}`]) {
    const tip = await commitOf(dir, ref);
    if (!tip) continue;
    if ((await gitOk(dir, ['rev-list', '--max-count=1', `${base}..${tip}`, '--'])).trim() !== '') return { tip, work: true };
    tips.push(tip);
  }
  return { tip: tips[0], work: false };
}

/** Two commits to compare: where a branch left the remote default branch, and its tip. Or why there are none. */
export type BranchRange = { branch: string; base: string; from: string; to: string; others: string[] } | { message: string; others: string[] };

/** `head` is the commit of the branch when the caller knows better than the refs here. */
async function branchRange(dir: string, repo: string, labels: string[], names: string[], tipFor: typeof tipOf, head?: string): Promise<BranchRange> {
  const base = (await defaultRemoteBranch(dir)).replace(/^remotes\//, '');
  const baseCommit = await commitOf(dir, `refs/remotes/${base}`);
  if (!baseCommit) return { message: `${repo} has no ${base} to compare with. Fetch from its remote first.`, others: [] };
  const tips = new Map<string, { tip?: string; work: boolean }>();
  for (const n of names) tips.set(n, await tipFor(dir, n, baseCommit));
  // The rule used everywhere, the first open branch or else the last, where open here counts work that is only on origin.
  const branch = beadBranch({ labels }, (n) => tips.get(n)!.work)!;
  const others = names.filter((n) => n !== branch);
  const tip = head ?? tips.get(branch)!.tip;
  if (!tip) return { message: `The branch ${branch} is not in ${repo}, here or on its remote. It may have been merged and deleted.`, others };
  const merge = await git(dir, ['merge-base', baseCommit, tip]);
  if (merge.code === 1) return { message: `The branch ${branch} shares no history with ${base}.`, others };
  if (merge.code !== 0) throw new DiffError(reason(merge.stderr) ?? `git merge-base exited ${merge.code}`);
  return { branch, base, from: merge.stdout.trim(), to: tip, others };
}

async function branchDiff(dir: string, repo: string, labels: string[], names: string[], l: DiffLimits): Promise<BeadDiff> {
  const r = await branchRange(dir, repo, labels, names, tipOf);
  if ('message' in r) return none(r.message, r.others);
  const { branch, base, others } = r;
  const d = await readDiff(dir, ['diff-tree'], [r.from, r.to], l);
  if (d.total === 0) return none(`The branch ${branch} has no changes of its own. Nothing is committed on it yet, or it is already in ${base}.`, others);
  return { state: 'diff', repo, branch, base, ...(others.length ? { others } : {}), ...d };
}

/** The branch as it was pushed, else as it is here. What others see of a pull request is what was pushed. */
async function pushedTip(dir: string, branch: string, base: string): Promise<{ tip?: string; work: boolean }> {
  const pushed = await commitOf(dir, `refs/remotes/origin/${branch}`);
  return pushed ? { tip: pushed, work: (await gitOk(dir, ['rev-list', '--max-count=1', `${base}..${pushed}`, '--'])).trim() !== '' } : tipOf(dir, branch, base);
}

/** A commit a forge named, when that is a commit's name. Anything else is as if it had said nothing. */
export const validSha = (sha: string | undefined): string | undefined => (sha !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? sha : undefined);

/**
 * The commits a review of a bead looks at (ADR 0058). `head` is the commit the forge says its pull request has: it must be
 * in the repo. Without a valid one, the pushed branch when the bead has a pull request, else the branch.
 */
export async function reviewRange(bead: { labels: string[]; repo: string; branches: string[]; dir: string; pr: boolean }, head?: string): Promise<BranchRange> {
  if (bead.branches.length === 0) return { message: 'This bead has no branch yet.', others: [] };
  const top = await git(bead.dir, ['rev-parse', '--show-cdup']);
  if (top.code !== 0 || top.stdout.trim() !== '') return { message: `${bead.repo} is not a Git repo.`, others: [] };
  const known = validSha(head);
  if (known) {
    if ((await git(bead.dir, ['cat-file', '-e', `${known}^{commit}`])).code !== 0) {
      return { message: `The commit ${known.slice(0, 8)} of the pull request is not in ${bead.repo}. Fetch from its remote first.`, others: [] };
    }
  }
  return branchRange(bead.dir, bead.repo, bead.labels, bead.branches, bead.pr ? pushedTip : tipOf, known);
}

/** Older ones do not know GIT_ATTR_SOURCE and say nothing, so the code's own attributes could hide a file. */
const GIT_NEEDED = [2, 41] as const;

export const gitIsEnough = (said: string): boolean => {
  const m = /(\d+)\.(\d+)/.exec(said);
  return m !== null && (Number(m[1]) > GIT_NEEDED[0] || (Number(m[1]) === GIT_NEEDED[0] && Number(m[2]) >= GIT_NEEDED[1]));
};

/** Throw unless this git can read a diff without the attributes of the code. */
export async function checkGit(dir: string): Promise<void> {
  const said = (await gitOk(dir, ['version'])).trim();
  if (!gitIsEnough(said)) throw new DiffError(`A review needs Git ${GIT_NEEDED.join('.')} or newer. This is ${reason(said) ?? 'an unknown version'}.`);
}

/**
 * What changed between two commits, for a review. The attributes of the code itself count for nothing here: with
 * `* -diff` in a .gitattributes, its author could hide a file from the reviewers as binary.
 */
export async function reviewDiff(dir: string, from: string, to: string, limits: DiffLimits): Promise<{ files: DiffFile[]; total: number; tooLarge?: true }> {
  const empty = (await gitOk(dir, ['hash-object', '-t', 'tree', '--stdin'])).trim();
  return readDiff(dir, ['diff-tree'], [from, to], limits, { GIT_ATTR_SOURCE: empty, GIT_NO_REPLACE_OBJECTS: '1' });
}

/**
 * The folder against HEAD, new files included. The new files must be in an index for git to compare them, so they go
 * into a copy of it in the temp folder, as empty entries: no content is hashed into the repo, and its index is not touched.
 */
async function uncommittedDiff(dir: string, repo: string, l: DiffLimits): Promise<BeadDiff> {
  const tmp = await mkdtemp(path.join(tmpdir(), 'strand-diff-'));
  try {
    const index = path.join(tmp, 'index');
    const env = { GIT_INDEX_FILE: index };
    const real = path.resolve(dir, (await gitOk(dir, ['rev-parse', '--git-path', 'index'])).replace(/\r?\n$/, ''));
    try {
      // git compares a file's content, not only its time and size, when the file is as new as the index. So the copy
      // keeps the index's time, in whole seconds: an older time only makes git compare more. Read before the copy, so an
      // index replaced in between is not given a later time than its own.
      const { atime, mtimeMs } = await stat(real);
      await copyFile(real, index);
      await utimes(index, atime, Math.floor(mtimeMs / 1000));
    } catch (e) {
      // A repo with nothing added yet has no index.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new DiffError(e instanceof Error ? e.message : String(e));
    }
    const head = await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    // No commit yet: compare with the empty tree. Without -w, hash-object only prints the id.
    const against = head.code === 0 ? head.stdout.trim() : (await gitOk(dir, ['hash-object', '-t', 'tree', '--stdin'])).trim();
    // A folder that is a repo of its own is listed with a trailing slash: it is not this repo's work.
    const fresh = (await gitOk(dir, ['ls-files', '-z', '--others', '--exclude-standard'], { env, maxOutput: l.output }))
      .split('\0')
      .filter((f) => f !== '' && !f.endsWith('/'));
    // Most likely a folder that should be ignored: reading it all would only end in "too large", so it is only listed.
    const many = fresh.length > l.files;
    if (fresh.length > 0 && !many) {
      const empty = (await gitOk(dir, ['hash-object', '--stdin'])).trim();
      await gitOk(dir, ['update-index', '-z', '--index-info'], { env, input: fresh.map((f) => `100644 ${empty} 0\t${f}\0`).join('') });
    }
    // Exits 1 when a file differs, which is what the diff is for. It writes the copy only.
    await git(dir, ['update-index', '-q', '--refresh'], { env });
    const d = await readDiff(dir, ['diff-index'], [against], l, env);
    if (many) {
      const files = [...listed(d.files), ...fresh.map((p): DiffFile => ({ path: p, status: 'added' }))].slice(0, l.files);
      return { state: 'diff', repo, files, total: d.total + fresh.length, tooLarge: true };
    }
    if (d.total === 0) return none(`${repo} has no uncommitted changes.`);
    return { state: 'diff', repo, ...d };
  } catch (e) {
    if (e instanceof OutputLimitError) throw new DiffError('it is too large even to list');
    throw e;
  } finally {
    await rm(tmp, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  }
}

/**
 * The diff of a bead's work. `branch`: what its branch changed since it left the remote default branch, from commits
 * only, never HEAD or the folder (in a GitButler workspace HEAD merges several branches). `uncommitted`: the repo
 * folder's changes, which every bead in that folder shares. `dir` is the folder of the bead's `repo:` label, or
 * undefined when that is no usable name.
 */
export async function beadDiff(
  bead: { labels: string[]; repo?: string; branches: string[]; dir?: string; /** Its worktree folder, or null when it works in one that is not there. */ worktree?: string | null },
  kind: DiffKind,
  limits: DiffLimits = DIFF_LIMITS,
): Promise<BeadDiff> {
  const { repo, branches } = bead;
  const own = kind === 'uncommitted' ? bead.worktree : undefined;
  const dir = own ?? bead.dir;
  if (!repo) return none('This bead has no repo, so there is nothing to compare.');
  if (kind === 'branch' && branches.length === 0) return none('This bead has no branch yet.');
  if (own === null) return none('This bead has no worktree on this PC, so nothing is uncommitted.');
  if (!dir || !(await stat(dir).then((s) => s.isDirectory(), () => false))) return none(`The repo folder ${repo} is not in the workspace.`);
  // An empty answer means the top of a working tree. A plain folder inside another repo is not this bead's repo.
  const top = await git(dir, ['rev-parse', '--show-cdup']);
  if (top.code !== 0 && !/not a git repository/i.test(top.stderr)) throw new DiffError(reason(top.stderr) ?? `git rev-parse exited ${top.code}`);
  if (top.code !== 0 || top.stdout.trim() !== '') return none(`${repo} is not a Git repo.`);
  if (kind === 'branch') return branchDiff(dir, repo, bead.labels, branches, limits);
  const d = await uncommittedDiff(dir, repo, limits);
  if (!own) return d;
  return d.state === 'diff' ? { ...d, own: true } : none("This bead's worktree has no uncommitted changes.");
}
