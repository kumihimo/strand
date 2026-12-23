// PreToolUse gate: a port of the gate rules in ~/.claude/hooks/bead-workflow.sh.
// One function per bash function, in the bash file's order, with the bash denial text.
// A rule that matches throws Denial, which onPreToolUse turns into { deny }. Any other error
// propagates to runHook, which writes it to stderr and allows the action.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { patchBinding, readBinding } from '../core/binding.ts';
import type { Binding } from '../core/binding.ts';
import type { ListedBead } from '../core/bd.ts';
import { beadIdsIn, branchesOf, isContainerType, planApprovedAt, prsOf } from '../core/facts.ts';
import { isTierLabel } from '../core/review.ts';
import { findBead } from '../core/snapshot.ts';
import type { Snapshot } from '../core/snapshot.ts';
import { folderKeys, insideFolder, isBelowRoot, linkedWorktree, repoFolderOf, repoTop, resolveFrom, writtenInside } from '../core/folders.ts';
import { isSafeRepoName, repoOf } from '../core/naming.ts';
import { beadMode, beginBead, defaultBranchText, existingWorktree, usesWorktrees, worktreeOf, worktreesRoot } from '../core/worktree.ts';
import { began } from '../core/presence.ts';
import { branchChange, commitMessage, commits, headMove, newBranch, pushedTo } from './git-args.ts';
import { GLOBAL_VALUE_FLAGS, UPDATE_VALUE_FLAGS, flagValue, flagValues, parseCalls, positional, type Call } from './parse.ts';
import { NO_EDITS, managerRefusal, managerScope } from './manager.ts';
import { markAsking, markWaiting } from './needs-you.ts';
import type { GateDeps, HookResult } from './runtime.ts';

export type GateInput = { session_id: string; cwd: string; tool_name: string; tool_input: Record<string, unknown> };

class Denial extends Error {}

function deny(reason: string): never {
  throw new Denial(reason);
}

const STACK_FLAGS = ['-A', '--above', '-B', '--below'];
const MESSAGE_FLAGS = ['-m', '--message'];

type Move = { to: string; made: boolean } | null;

/** One hook call: the input, the deps, and the binding and snapshot, each read at most once. */
class Gate {
  input: GateInput;
  deps: GateDeps;
  #binding: Binding | undefined;
  #snapshot: Promise<Snapshot> | undefined;
  #manager: boolean | undefined;
  #worktree: string | undefined;
  /** By repo folder: the branch an earlier command of this line makes or switches to, which git does not know yet. Null: it cannot be told. */
  readonly #moved = new Map<string, Move>();
  /** What a folder is compared by, looked up once in this call. */
  readonly key = folderKeys();

  constructor(input: GateInput, deps: GateDeps) {
    this.input = input;
    this.deps = deps;
  }

  get cwd(): string {
    return this.input.cwd || '.';
  }

  binding(): Binding {
    return (this.#binding ??= readBinding(this.deps.trackerDir, this.input.session_id));
  }

  snapshot(): Promise<Snapshot> {
    return (this.#snapshot ??= this.deps.snapshot());
  }

  /** This session is a manager chat: it works no bead, whatever its binding says. */
  manager(): boolean {
    return (this.#manager ??= managerScope(this.deps, this.input.session_id) !== undefined);
  }

  /** bash `bound`: the bead id, `none`, or empty. */
  bound(): string | undefined {
    if (this.manager()) return undefined;
    const b = this.binding();
    return b.bead || (b.none ? 'none' : undefined);
  }

  /** The bead by id. Like bd, an id typed without its prefix (`a1b` for `sub-a1b`) also resolves. */
  async bead(id: string): Promise<ListedBead | undefined> {
    const s = await this.snapshot();
    return findBead(s, id);
  }

  /** The bound bead's worktree on disk (ADR 0043). It alone decides that the bead works there: no bd call. */
  worktree(): string | undefined {
    const id = this.bound();
    return isBead(id) ? (this.#worktree ??= existingWorktree(this.deps, id)) : undefined;
  }

  /** The bound bead's branch is made in a git worktree. A session with no bead follows the setting. */
  async worktreeMode(): Promise<boolean> {
    if (!usesWorktrees(this.deps)) return false;
    const id = this.bound();
    if (!isBead(id)) return this.deps.branches === 'worktree';
    if (this.worktree()) return true;
    const bead = await this.bead(id);
    return bead !== undefined && beadMode(this.deps, bead) === 'worktree';
  }

  moved(repo: string): Move | undefined {
    return this.#moved.get(this.key(repo));
  }

  setMoved(repo: string, move: Move): void {
    this.#moved.set(this.key(repo), move);
  }

  inside(child: string, parent: string): boolean {
    return insideFolder(child, parent, this.key);
  }

  /** In the workspace, also by its text only (a repo folder there may be a link out of it), or where the bead's repo folder leads. */
  async inWorkspace(p: string): Promise<boolean> {
    const root = this.deps.workspaceRoot;
    if (writtenInside(p, root) || this.inside(p, root)) return true;
    const own = this.worktree();
    const main = own && linkedWorktree(own)?.main;
    if (main) return this.inside(p, main);
    const id = this.bound();
    const bead = isBead(id) ? await this.bead(id) : undefined;
    const repo = bead && repoOf(bead);
    return !!repo && isSafeRepoName(repo) && this.inside(p, join(root, repo));
  }

  /** The folder git answers from for the bound bead: every worktree of a repo knows all its branches. */
  get repoDir(): string {
    return this.worktree() ?? this.cwd;
  }
}

/** bash `is_bead`. */
function isBead(id: string | undefined): id is string {
  return !!id && id !== 'none';
}

/** bash `bead_ids_in`: known bead ids in the text, each once. */
async function beadIdsInText(g: Gate, text: string): Promise<string[]> {
  if (text.trim() === '') return [];
  const s = await g.snapshot();
  return [...new Set(beadIdsIn(text, s.prefixes, s.ids))];
}

/** bash `bead_of_branch`. */
async function beadOfBranch(g: Gate, name: string): Promise<string | undefined> {
  const label = `branch:${name}`;
  for (const b of (await g.snapshot()).beads.values()) if (b.labels.includes(label)) return b.id;
  return undefined;
}

/** bash `pr_merged`: a `pr:` label for the origin repo whose number ends a subject on the default remote branch. */
async function prMerged(g: Gate, bead: ListedBead): Promise<boolean> {
  const prs = prsOf(bead.labels);
  if (prs.length === 0) return false;
  const repo = await g.deps.remoteRepo(g.repoDir);
  if (repo === undefined) return false;
  const numbers = prs.filter((p) => `${p.owner}/${p.repo}` === repo).map((p) => p.number);
  if (numbers.length === 0) return false;
  return (await g.deps.mergedPrNumbers(g.repoDir, numbers)).length > 0;
}

/** bash `open_branch_of`: the bead's first open branch, unless its PR merged. */
async function openBranchOf(g: Gate, bead: ListedBead | undefined): Promise<string | undefined> {
  if (!bead || (await prMerged(g, bead))) return undefined;
  for (const name of branchesOf(bead.labels)) {
    if (await g.deps.branchOpen(g.repoDir, name)) return name;
  }
  return undefined;
}

// --- gate (PreToolUse) ----------------------------------------------------------------------

/** bash `on_gate`. */
export async function onPreToolUse(input: GateInput, deps: GateDeps): Promise<HookResult> {
  const g = new Gate(input, deps);
  try {
    switch (input.tool_name) {
      case 'Edit':
      case 'Write':
      case 'NotebookEdit':
        await gateEdit(g);
        break;
      case 'Bash':
      case 'PowerShell':
        await eachCommand(g);
        break;
      case 'ExitPlanMode':
        await gatePlan(g);
        // Allowed: the plan approval dialog is on screen now.
        markWaiting(deps, input.session_id, 'PreToolUse', true);
        markAsking(deps, input.session_id, 'PreToolUse', input);
        break;
      case 'AskUserQuestion':
        // No rule: a question is always allowed. It is on screen now, so the session waits for the engineer.
        markWaiting(deps, input.session_id, 'PreToolUse', true);
        markAsking(deps, input.session_id, 'PreToolUse', input);
        break;
    }
  } catch (e) {
    if (e instanceof Denial) return { deny: e.message };
    throw e;
  }
  return {};
}

/** Forward slashes, lower case, and a Git Bash `/c/...` path as `c:/...`. */
function lower(p: string): string {
  return p
    .replace(/\\/g, '/')
    .toLowerCase()
    .replace(/^\/([a-z])\//, '$1:/');
}

function under(p: string, dir: string): boolean {
  const d = lower(dir).replace(/\/+$/, '');
  return d !== '' && p.startsWith(d + '/');
}

/** Memory, plans, hooks and scratch files are not project work. A temp folder that is a whole drive, or relative, is a mistake. */
const freeFolders = (g: Gate): string[] => [...new Set([`${g.deps.home}/.claude`, ...g.deps.tmpDirs])].filter(isBelowRoot);

/** The file is in one of them by its text. */
function exempt(g: Gate, p: string): boolean {
  return freeFolders(g).some((d) => under(p, d)) || p.includes('/appdata/local/temp/') || p.startsWith('/tmp/');
}

/**
 * Refuse the edit, unless the file is in a free folder by another name: TEMP is often a short path on Windows, and
 * ~/.claude may be a link. Looked up only here, so an edit that is allowed anyway never waits for a folder that is away.
 */
function denyEdit(g: Gate, raw: string, reason: string): void {
  if (raw !== '' && freeFolders(g).some((d) => isBelowRoot(g.key(d)) && g.inside(resolveFrom(g.cwd, raw), d))) return;
  deny(reason);
}

/** bash `gate_edit`, plus the Specify rule: a bead whose plan is not approved edits only docs/rfc and docs/adr. */
async function gateEdit(g: Gate): Promise<void> {
  const ti = g.input.tool_input;
  const raw = typeof ti.file_path === 'string' ? ti.file_path : typeof ti.notebook_path === 'string' ? ti.notebook_path : '';
  const p = lower(raw);
  if (raw && usesWorktrees(g.deps) && isBead(g.bound())) await gateEditPlace(g, resolveFrom(g.cwd, raw));
  if (exempt(g, p)) return;
  if (g.manager()) return denyEdit(g, raw, NO_EDITS);
  const b = g.binding();
  if (!g.bound()) {
    return denyEdit(
      g,
      raw,
      "No bead is bound to this session. Plan the work with a 'Bead: <id>', 'Bead: new' or 'Bead: none' line and have the user approve it, or confirm a bead with the user and run 'bd update <id> --claim', then retry. If the user said no bead is needed, run 'strand none'.",
    );
  }
  if (!isBead(b.bead) || b.none || b.approved) return;
  if (/(^|\/)docs\/(rfc|adr)\//.test(p)) return;
  // A bead deleted elsewhere makes show throw: runHook allows and logs it.
  const bead = await g.deps.show(b.bead);
  if (bead.status === 'closed') return; // closed elsewhere: never deny edits forever
  if (planApprovedAt(bead.notes) === undefined) {
    return denyEdit(
      g,
      raw,
      `Bead ${b.bead} is in Specify. Write the spec to the bead (bd update -d, --acceptance, --design-file), then stop: the engineer approves it with Approve spec in the cockpit or /strand:approve ${b.bead}, or in a plan that carries the line \`Bead: ${b.bead}\`. File edits wait for that.`,
    );
  }
  patchBinding(g.deps.trackerDir, g.input.session_id, { approved: true });
}

/** New (ADR 0043): a bead in a worktree is edited there, not in its repo folder or in another bead's worktree. */
async function gateEditPlace(g: Gate, file: string): Promise<void> {
  const own = g.worktree();
  if (own && g.inside(file, own)) return;
  const { workspaceRoot } = g.deps;
  const id = g.bound()!;
  // Files only, so a GitButler bead's edits cost no bd call here.
  if (g.deps.branches !== 'worktree' && worktreeOf(g.deps, id) === undefined && began(g.deps.trackerDir, id) !== 'worktree') return;
  // A file outside the workspace is nobody's worktree.
  if (!(await g.inWorkspace(file))) return;
  const bead = await g.bead(id);
  if (!bead || bead.status === 'closed' || beadMode(g.deps, bead) !== 'worktree') return;
  const repo = repoOf(bead);
  if (!g.inside(file, worktreesRoot(workspaceRoot)) && !(repo && g.inside(file, join(workspaceRoot, repo)))) return;
  deny(own ? `Bead ${bead.id} works in its own git worktree, ${own}. Edit the file there.` : noWorktree(bead.id));
}

const noWorktree = (id: string): string => `Bead ${id} has no git worktree yet. Run strand worktree ${id}, then work in the folder it prints.`;

/** bash `each_command`: run gateCommand for each but, git, bd and strand command in the line. */
async function eachCommand(g: Gate): Promise<void> {
  const command = g.input.tool_input.command;
  if (typeof command !== 'string') return;
  for (const call of parseCalls(command)) await gateCommand(g, call);
}

/** bash `gate_command`, plus `strand approve` and `strand review`. args[0] is the tool name. */
async function gateCommand(g: Gate, { args, dirs }: Call): Promise<void> {
  const refusal = g.manager() ? managerRefusal(args) : undefined;
  if (refusal !== undefined) deny(refusal);
  const [tool, a1, a2] = args;
  if ((tool === 'but' || tool === 'git') && (await g.worktreeMode())) {
    if (tool === 'git') return gateWorktree(g, args, dirs && resolveFrom(g.cwd, ...dirs));
    if (isBead(g.bound()) && (a1 === 'commit' || a1 === 'reword' || (a1 === 'branch' && a2 === 'new'))) {
      deny(`Bead ${g.bound()} works in a git worktree, not in GitButler. ${g.worktree() ? `Use git in ${g.worktree()}: git switch -c, git commit, git branch -m.` : noWorktree(g.bound()!)}`);
    }
  }
  if (tool === 'but' && a1 === 'branch' && a2 === 'new') return gateBranchNew(g, args.slice(3));
  if (tool === 'but' && a1 === 'reword') return gateReword(g, args.slice(2));
  if (tool === 'but' && a1 === 'commit') return gateCommit(g, args.slice(2));
  if (tool === 'git' && (a1 === 'checkout' || a1 === 'switch' || a1 === 'branch')) return gateGitBranch(g, args);
  if (tool === 'git' && a1 === 'commit') return gateMessage(g, commitMessage(args));
  // Its tier is a label.
  if (tool === 'bd' && namesLabels(args).some((v) => v.split(',').some((l) => isTierLabel(l.trim())))) return gateReview();
  if (tool === 'bd' && a1 === 'close') return gateCloseAll(g, args.slice(2));
  if (tool === 'bd' && a1 === 'update') return gateUpdate(g, args.slice(2));
  if (tool === 'strand' && a1 === 'approve') return gateApprove();
  // Of `strand review` a session has only `show`, written so: anything else may start one.
  if (tool === 'strand' && a1 === 'review' && a2 !== 'show') return gateReview();
}

/** bash `gate_name`. */
async function gateName(g: Gate, name: string): Promise<void> {
  const ids = await beadIdsInText(g, name);
  if (ids.length > 0) {
    deny(`Branch name '${name}' contains bead id ${ids.join(', ')}. Bead ids stay on this PC: name branches <username>/<topic>, and the bead finds its branch through its branch: label.`);
  }
}

/** bash `gate_message`. */
async function gateMessage(g: Gate, text: string): Promise<void> {
  const ids = await beadIdsInText(g, text);
  if (ids.length > 0) deny(`The commit message names bead ${ids.join(', ')}. Bead ids stay on this PC: leave them out of commit messages.`);
}

/** bash `gate_branch_new`. args are the words after `but branch new`. */
async function gateBranchNew(g: Gate, args: string[]): Promise<void> {
  const name = positional(args, STACK_FLAGS);
  if (name === undefined) deny('Name the branch: but branch new <username>/<topic>.');
  await gateName(g, name);
  const id = g.bound();
  if (!isBead(id)) {
    deny('A branch belongs to one bead, and this session has none. Claim the bead first (bd update <id> --claim), or start the work in a session for that bead.');
  }
  const bead = await g.bead(id);
  if (bead?.status === 'closed') deny(`Bead ${id} is closed. A new branch needs an open bead.`);
  const other = await openBranchOf(g, bead);
  if (other !== undefined && other !== name) {
    deny(`Bead ${id} already has branch ${other}, and a bead has one branch. Commit to it with but commit --branch ${other}, or file a new bead for separate work.`);
  }
  const parent = flagValue(args, STACK_FLAGS);
  if (parent === undefined) return;
  if ((await beadOfBranch(g, parent)) === undefined) {
    deny(`Stack on a branch by its full name, and only on a branch that belongs to a bead: '${parent}' has no bead with label branch:${parent}.`);
  }
}

/** bash `gate_reword`. args are the words after `but reword`. */
async function gateReword(g: Gate, args: string[]): Promise<void> {
  const target = positional(args, ['-m', '--message', '-F', '--file']);
  if (target === undefined) return;
  const name = flagValue(args, MESSAGE_FLAGS);
  if (name === undefined) return;
  if (name.includes('/') && !/\s/.test(name)) {
    await gateName(g, name);
    if (!(await g.deps.refExists(g.cwd, target))) {
      deny(`Rename a branch by its full name (but reword <old-name> -m ${name}), so its bead label follows.`);
    }
  } else {
    await gateMessage(g, name);
  }
}

/** bash `gate_commit`. args are the words after `but commit`. */
async function gateCommit(g: Gate, args: string[]): Promise<void> {
  await gateMessage(g, flagValues(args, MESSAGE_FLAGS).join('\n'));
  if (flagValue(args, STACK_FLAGS) !== undefined) {
    deny('Make a new branch with but branch new, then commit with but commit --branch <name>, so the branch is labelled on its bead.');
  }
  const id = g.bound();
  if (!isBead(id)) deny("Commits land on a bead's branch, and this session has no bead. Claim the bead first (bd update <id> --claim).");
  const bead = await g.bead(id);
  const own = (await openBranchOf(g, bead)) ?? branchesOf(bead?.labels ?? []).at(-1);
  if (own === undefined) {
    deny(`Bead ${id} has no branch yet. Make one with but branch new <username>/<topic>, then commit with but commit --branch <that name>.`);
  }
  const target = flagValue(args, ['-b', '--branch']);
  if (target !== own) {
    deny(`This session is bead ${id}, whose branch is ${own}. Commit with but commit --branch ${own}. Changes for another bead belong in that bead's session.`);
  }
}

/** bash `gate_git_branch`. args start with `git`. */
async function gateGitBranch(g: Gate, args: string[]): Promise<void> {
  const name = flagValue(args, ['-b', '-B', '-c', '-C', '--create', '--force-create']);
  if (name !== undefined) {
    await gateName(g, name);
  } else if (args[1] === 'branch' && !args.some((a) => ['-d', '-D', '-l', '--delete', '--list'].includes(a))) {
    // "git branch <name>" and "git branch -m [<old>] <new>": the new name is last.
    const last = args[args.length - 1]!;
    if (args.length > 2 && !last.startsWith('-')) await gateName(g, last);
  }
}

/**
 * New (ADR 0043): the rules of `but branch new`, `but reword` and `but commit` for plain git, for a bead in a
 * worktree. `dir` is where the command runs, undefined when the line does not say: then only names and messages are
 * checked. Folders outside the workspace, the workspace root itself and the tracker are not project repos.
 */
async function gateWorktree(g: Gate, args: string[], dir: string | undefined): Promise<void> {
  const make = newBranch(args);
  const change = branchChange(args);
  if (make) await gateName(g, make.name);
  if (change) await gateName(g, 'make' in change ? change.make : change.rename);
  if (args[1] === 'commit' || args[1] === 'merge') await gateMessage(g, commitMessage(args));
  const push = args[1] === 'push' ? pushedTo(args) : undefined;
  for (const name of push?.writes ?? []) await gateName(g, name);

  const { workspaceRoot, trackerDir } = g.deps;
  if (dir === undefined || !(await g.inWorkspace(dir)) || g.key(dir) === g.key(workspaceRoot) || g.inside(dir, trackerDir)) return;
  const adds = commits(args);
  const branches = make !== undefined || (change !== undefined && 'make' in change);
  const id = g.bound();
  if (!isBead(id)) {
    if (branches) deny('A branch belongs to one bead, and this session has none. Claim the bead first (bd update <id> --claim), or start the work in a session for that bead.');
    if (adds) deny("Commits land on a bead's branch, and this session has no bead. Claim the bead first (bd update <id> --claim).");
    return;
  }
  const move = headMove(args);
  if (!branches && !adds && !change && !push && !move && args[1] !== 'worktree') return; // it changes no branch
  if (args[1] === 'worktree') {
    if (['add', 'remove', 'move'].includes(args[2] ?? '')) deny(`Strand makes and removes the worktrees. For this bead's, run strand worktree ${id}.`);
    return;
  }
  const own = g.worktree();
  const bead = await g.bead(id);
  const elsewhere = isOtherRepo(g, bead, dir);
  const at = elsewhere ? dir : g.repoDir;
  const base = (await g.deps.defaultBranch?.(at)) ?? defaultBranchText(at);
  const trunk = base.replace(/^origin\//, '');
  // A repo with no origin has no PR that could change its default branch.
  const guarded = !elsewhere || (await g.deps.hasOrigin?.(dir)) !== false;
  if (push) {
    if (guarded && [...push.writes, ...push.deletes].includes(trunk)) deny(`${base} changes only when a PR merges. Push the bead's own branch.`);
    if (push.many) deny("This pushes more than the bead's branch. Push that one by its name.");
    return;
  }
  const mine = branchesOf(bead?.labels ?? []);
  const key = elsewhere ? (repoTop(dir) ?? dir) : own;
  if (move) {
    if (key === undefined || !g.inside(dir, key)) return;
    if (move === 'unknown') g.setMoved(key, null);
    else if (mine.includes(move.to) || (!/[~^]|@\{/.test(move.to) && (await g.deps.refExists(key, move.to)))) // `x~1` is a commit, not branch x
      g.setMoved(key, { to: move.to, made: false });
    else if (move.mayBeFile && (existsSync(resolveFrom(dir, move.to)) || (await g.deps.isTracked?.(dir, move.to)))) return; // a file, perhaps deleted from disk
    else g.setMoved(key, null);
    return;
  }
  if (elsewhere) return gateOtherRepo(g, { make: make?.name, adds: adds && guarded, dir, key: key!, base, trunk });
  if (!own) deny(noWorktree(id));
  if (!g.inside(dir, own)) deny(`Bead ${id} works in its own git worktree, ${own}. Run git there (git -C "${own}" ...), not in ${dir}.`);
  if (change && 'make' in change) deny(`Make the branch with git switch --no-track -c ${change.make} ${base}, so it is labelled on its bead.`);
  if (change) {
    if (change.from === undefined) deny(`Rename a branch by its full name (git branch -m <old-name> ${change.rename}), so its bead label follows.`);
    return;
  }
  if (make) {
    if (bead?.status === 'closed') deny(`Bead ${id} is closed. A new branch needs an open bead.`);
    const other = await openBranchOf(g, bead);
    if (other !== undefined && other !== make.name) {
      deny(`Bead ${id} already has branch ${other}, and a bead has one branch. Commit to it, or file a new bead for separate work.`);
    }
    const start = make.start?.replace(/^refs\/(heads|remotes)\//, '');
    const plain = start === undefined || ['HEAD', 'origin/HEAD', base, make.name].includes(start) || mine.includes(start.replace(/^origin\//, ''));
    if (!plain && (await beadOfBranch(g, start.replace(/^origin\//, ''))) === undefined) {
      deny(`Start the branch from ${base}, or stack it on a branch that belongs to a bead: '${start}' has no bead with label branch:${start}.`);
    }
    g.setMoved(own, { to: make.name, made: true });
    return;
  }
  const moved = g.moved(own);
  if (moved?.made) return;
  if (moved === null) deny(TWO_COMMANDS);
  const on = moved ? moved.to : await g.deps.currentBranch?.(own);
  if (on === undefined) return; // git cannot say
  if (on !== null && mine.includes(on)) return;
  if (mine.length === 0) deny(`Bead ${id} has no branch yet. Make one with git switch --no-track -c <username>/<topic> ${base}, then commit.`);
  const target = (await openBranchOf(g, bead)) ?? mine.at(-1)!;
  deny(`This session is bead ${id}, whose branch is ${target}, but the worktree is on ${on ?? 'no branch'}. Run git switch ${target} first. Changes for another bead belong in that bead's session.`);
}

const TWO_COMMANDS = 'This line moves to another commit or branch before it commits, so it is not known where the commit lands. Run them as two commands.';

/** A repo of the workspace that is neither the bead's own, in any worktree of it, nor in the worktrees folder: a docs repo, or a `context:` folder. */
function isOtherRepo(g: Gate, bead: ListedBead | undefined, dir: string): boolean {
  const { workspaceRoot } = g.deps;
  if (g.inside(dir, worktreesRoot(workspaceRoot))) return false;
  const own = g.worktree();
  const repo = bead && repoOf(bead);
  const home = (own && linkedWorktree(own)?.main) ?? (repo && join(workspaceRoot, repo));
  return !!home && !g.inside(dir, home) && !g.inside(repoFolderOf(dir), home);
}

/** Work in another repo gets no label and no worktree. Its default branch still changes only by a PR. */
async function gateOtherRepo(g: Gate, c: { make?: string; adds: boolean; dir: string; key: string; base: string; trunk: string }): Promise<void> {
  if (c.make !== undefined) g.setMoved(c.key, { to: c.make, made: true });
  if (!c.adds) return;
  const moved = g.moved(c.key);
  if (moved === null) deny(TWO_COMMANDS);
  if ((moved ? moved.to : await g.deps.currentBranch?.(c.key)) === c.trunk) {
    deny(`${c.dir} is on ${c.trunk}, which changes only when a PR merges. Make a branch first: git switch --no-track -c <username>/<topic> ${c.base}.`);
  }
}

/** bash `gate_close_all`. args are the words after `bd close`. */
async function gateCloseAll(g: Gate, args: string[]): Promise<void> {
  for (const id of args) if (!id.startsWith('-')) await gateClose(g, id);
}

/** bash `gate_close`. */
async function gateClose(g: Gate, id: string): Promise<void> {
  const bead = await g.bead(id);
  if (!bead) return;
  const name = await openBranchOf(g, bead);
  if (name !== undefined) {
    deny(`Bead ${bead.id} has branch ${name}, which is not merged into the remote default branch. It closes itself when its PR merges.`);
  }
}

/** bash `gate_update`, plus the WIP check on a claim. args are the words after `bd update`. */
async function gateUpdate(g: Gate, args: string[]): Promise<void> {
  const id = positional(args, [...UPDATE_VALUE_FLAGS, ...GLOBAL_VALUE_FLAGS.bd!]);
  if (id === undefined) return;
  const status = flagValue(args, ['-s', '--status']);
  if (status === 'closed') await gateClose(g, id);
  if (args.includes('--claim') || status === 'in_progress') {
    await gateSwitch(g, id);
    await gateWip(g, id);
    await noteStart(g, id);
  }
}

/**
 * New (ADR 0056): a claim is about to run. Only now is it known whether the bead starts here or was in progress already,
 * and so whether it follows the setting. Nothing here refuses or stops the rest of the gate.
 */
async function noteStart(g: Gate, typed: string): Promise<void> {
  try {
    const bead = await g.bead(typed);
    if (bead) beginBead(g.deps, bead);
  } catch (e) {
    process.stderr.write(`strand hook PreToolUse: how ${typed} begins: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

/** bash `gate_switch`: one bead per chat, except the next child of an approved epic. */
async function gateSwitch(g: Gate, typed: string): Promise<void> {
  const bound = g.bound();
  if (!isBead(bound)) return;
  const next = await g.bead(typed);
  const id = next?.id ?? typed;
  // A binding may hold an id typed without its prefix: compare canonical ids.
  const bead = await g.bead(bound);
  const current = bead?.id ?? bound;
  if (current === id) return;
  if (!bead || bead.status === 'closed') return;
  const epic = g.binding().epic;
  if (epic && next) {
    const { parentOf } = await import('../core/snapshot.ts');
    if (parentOf(next) === epic) return;
  }
  deny(`This chat is bead ${current}, which is still open. One chat holds one bead: start a new session for ${id}. If ${current} is finished, let it close on merge first.`);
}

/** bash `gate_plan`, plus the WIP check for a plan that names a bead. */
async function gatePlan(g: Gate): Promise<void> {
  if (g.manager()) return; // a plan in a manager chat claims no bead
  const m = /[Bb]ead:[*_\s]*([A-Za-z0-9._-]+)/.exec(stringsIn(g.input.tool_input).join('\n'));
  if (!m) {
    // No Bead: line in a bound session: the plan is for the bound bead (track does the same).
    const bound = g.bound();
    if (isBead(bound)) await gateWip(g, bound);
    return;
  }
  const named = m[1]!;
  const fresh = ['none', 'new'].includes(named.toLowerCase());
  await gateSwitch(g, fresh ? 'a new bead' : named);
  if (!fresh) await gateWip(g, named);
}

/** Every string inside a JSON value, depth first (jq `[.. | strings]`). */
function stringsIn(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(stringsIn);
  if (v && typeof v === 'object') return Object.values(v).flatMap(stringsIn);
  return [];
}

/** New: Claude may not approve a spec. That is the engineer's decision. */
function gateApprove(): void {
  deny("Approving the spec is the engineer's decision. Ask them to approve the plan, run /strand:approve, or use the cockpit.");
}

/** What a bd command that writes says of labels. Reading by one is free. */
function namesLabels(args: string[]): string[] {
  if (args[1] === 'label') return args.slice(2);
  return ['update', 'create', 'new', 'q'].includes(args[1] ?? '') ? flagValues(args, ['-l', '--label', '--labels', '--add-label', '--remove-label', '--set-labels']) : [];
}

/** New (ADR 0058): a review of the pull request starts, stops and gets its tier only by the engineer's hand. It costs them money. */
function gateReview(): void {
  deny("A review by agents is the engineer's to start, stop and choose: it costs more. Ask them to do it in the cockpit or their own terminal. You can read one with strand review show <bead id>.");
}

/** New: in `refuse` mode, starting Build on a work item is denied at a WIP limit (RFC 0003 section 8). */
async function gateWip(g: Gate, id: string): Promise<void> {
  if (g.deps.wip.mode !== 'refuse') return;
  const bead = await g.bead(id);
  if (bead && isContainerType(bead.issue_type)) return; // an epic or milestone is not a work item; its beads are checked when claimed
  const [{ wipOf }, { checkBuild }] = await Promise.all([import('../core/snapshot.ts'), import('../core/wip.ts')]);
  const verdict = checkBuild(wipOf(await g.snapshot(), bead?.id ?? id), g.deps.wip, 'refuse');
  if (!verdict.ok) deny(verdict.reason!);
}
