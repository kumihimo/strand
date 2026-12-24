// `strand audit` and the SessionStart drift report: a port of `audit_report` in ~/.claude/hooks/bead-workflow.sh.
// Each applied GitButler stack, top first, with the bead that owns each branch and "  ! <problem>" lines.
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { ListedBead } from './bd.ts';
import { bindingsFor } from './binding.ts';
import { butStackHeads } from './but.ts';
import { beadIdsIn } from './facts.ts';
import { linkedWorktree, repoFolderOf, sameFolder } from './folders.ts';
import { localStage } from './snapshot.ts';
import type { Snapshot } from './snapshot.ts';
import { titleState } from './stage.ts';
import type { ManagerEntry, SessionEntry } from './sessions.ts';
import { stateFile } from './state.ts';
import { beadOfWorktree, type Place } from './worktree.ts';
import { currentBranch, keepReason, worktreesIn } from './worktree-git.ts';

export type StackHead = { stack: number; name: string };

export type AuditOptions = {
  /** Print nothing unless there is a problem (bash `drift`). */
  quiet?: boolean;
  /** Where the session bindings live, for the chat column. Without it every chat reads `none`. */
  trackerDir?: string;
  /** The stack reader; `butStackHeads` by default. */
  heads?: (repoDir: string) => Promise<StackHead[]>;
};

/** bash `bead_of_branch`: the first bead with label `branch:<name>`. */
function beadOfBranch(s: Snapshot, name: string): ListedBead | undefined {
  const label = `branch:${name}`;
  for (const b of s.beads.values()) if (b.labels.includes(label)) return b;
  return undefined;
}

/** bash `chat_of`, minus the title lookup: the most recently written binding that holds the bead. */
function chatOf(trackerDir: string | undefined, id: string): string | undefined {
  if (!trackerDir) return undefined;
  let best: { sid: string; at: number } | undefined;
  for (const { sessionId } of bindingsFor(trackerDir, id)) {
    let at = 0;
    try {
      at = statSync(stateFile(trackerDir, 'bindings', `${sessionId}.json`)).mtimeMs;
    } catch {
      // gone since it was listed
    }
    if (!best || at > best.at) best = { sid: sessionId, at };
  }
  return best && `session ${best.sid.slice(0, 8)}`;
}

/** Beads this bead depends on, parent-child links aside. */
function depsOf(b: ListedBead): string[] {
  return b.dependencies.filter((d) => d.type !== 'parent-child').map((d) => d.depends_on_id);
}

/** bash `audit_report`. A failing but call prints nothing, as the bash hook does. */
export async function auditReport(repoDir: string, s: Snapshot, opts: AuditOptions = {}): Promise<string> {
  let heads: StackHead[];
  try {
    heads = await (opts.heads ?? butStackHeads)(repoDir);
  } catch {
    return '';
  }
  if (heads.length === 0) return '';
  const out: string[] = [];
  const seen = new Map<string, string>();
  let lastStack: number | undefined;
  let upper: { name: string; id?: string } | undefined;
  let problems = 0;
  for (const { stack, name } of heads) {
    if (stack !== lastStack) {
      out.push(`Stack ${stack} (top first)`);
      upper = undefined;
      lastStack = stack;
    }
    const bead = beadOfBranch(s, name);
    const id = bead?.id;
    const state = bead && titleState(localStage(bead), bead.status);
    if (bead) out.push(`  ${name}  ${state}: ${bead.id} ${bead.title}  [chat: ${chatOf(opts.trackerDir, bead.id) ?? 'none'}]`);
    else out.push(`  ${name}  (no bead)`);
    const lines: string[] = [];
    if (!id) lines.push(`  ! No bead has the label branch:${name}`);
    if (beadIdsIn(name, s.prefixes, s.ids).length > 0) lines.push('  ! Bead id in the branch name');
    if (id && state === 'DONE') lines.push(`  ! Bead ${id} is closed but its branch is not merged`);
    if (id && seen.has(id)) lines.push(`  ! Bead ${id} also owns ${seen.get(id)}`);
    if (id && upper?.id && upper.id !== id && !depsOf(s.beads.get(upper.id)!).includes(id)) {
      lines.push(`  ! ${upper.name} sits on ${name}, but bead ${upper.id} does not depend on ${id}`);
    }
    if (lines.length > 0) {
      out.push(...lines);
      problems++;
    }
    if (id) seen.set(id, name);
    upper = { name, id };
  }
  if (problems === 0) {
    if (opts.quiet) return '';
    return ['Branches and beads: no drift.', ...out].join('\n');
  }
  return [`Branches and beads: ${problems} with drift. Fix with but reword, bd update --add-label branch:<name>, bd dep add.`, ...out].join('\n');
}

/**
 * Lines for live index entries that ran in a session host which is gone: the entry names a `host` that is not
 * among `knownHostIds` (the running hosts and the hosts of journal entries). Entries without a `host` (made by a
 * terminal outside a host) are never reported. No lines when there is no problem.
 */
export function goneHostLines(
  live: readonly (Pick<SessionEntry, 'sessionId' | 'beadId' | 'endedAt' | 'host'> | Pick<ManagerEntry, 'sessionId' | 'manager' | 'scope' | 'endedAt' | 'host'>)[],
  knownHostIds: Iterable<string>,
): string[] {
  const known = new Set(knownHostIds);
  const out: string[] = [];
  for (const e of live) {
    if (e.endedAt || e.host === undefined || known.has(e.host)) continue;
    const of = 'manager' in e ? `the manager chat for ${e.scope}` : `bead ${e.beadId}`;
    out.push(`  ! Session ${e.sessionId.slice(0, 8)} of ${of} ran in a session host that is gone (host ${e.host.slice(0, 8)})`);
    out.push(
      'manager' in e
        ? '    Resume it from the chat in the cockpit, then stop it.'
        : `    Resume it from the cockpit, or run \`strand work ${e.beadId} --resume ${e.sessionId}\` and end it.`,
    );
  }
  return out;
}

/** GitButler runs this repo: its workspace branch is checked out in the repo folder. Files only. */
export function onGitButler(repoDir: string): boolean {
  try {
    return readFileSync(join(repoFolderOf(repoDir), '.git', 'HEAD'), 'utf8').startsWith('ref: refs/heads/gitbutler/');
  } catch {
    return false;
  }
}

/**
 * The worktrees of the repo at `repoDir`, each with its branch, bead and chat, and "  ! <problem>" lines (ADR 0043).
 * With `quiet`, nothing unless there is a problem, and a closed bead's worktree that is about to go is none.
 */
export async function worktreeReport(p: Place, repoDir: string, s: Snapshot, opts: { quiet?: boolean } = {}): Promise<string> {
  const out: string[] = [];
  let problems = 0;
  for (const dir of worktreesIn(p.workspaceRoot)) {
    const link = linkedWorktree(dir);
    if (!link || !sameFolder(link.main, repoFolderOf(repoDir))) continue;
    const id = beadOfWorktree(p, dir, s.beads);
    const bead = id === undefined ? undefined : s.beads.get(id);
    const branch = await currentBranch(dir);
    const lines: string[] = [];
    if (!bead) lines.push('  ! No bead has this id. If nothing in it is needed, remove it with git worktree remove');
    if (branch) {
      const owner = beadOfBranch(s, branch);
      if (!owner) lines.push(`  ! No bead has the label branch:${branch}`);
      else if (bead && owner.id !== bead.id) lines.push(`  ! It is on the branch of bead ${owner.id}`);
      if (beadIdsIn(branch, s.prefixes, s.ids).length > 0) lines.push('  ! Bead id in the branch name');
    }
    if (bead?.status === 'closed') {
      const reason = await keepReason(p.trackerDir, bead.id, dir);
      if (reason && !(opts.quiet && reason.startsWith('session '))) lines.push(`  ! Bead ${bead.id} is closed but its worktree stays: ${reason}`);
    }
    const of = bead ? `${titleState(localStage(bead), bead.status)}: ${bead.id} ${bead.title}  [chat: ${chatOf(p.trackerDir, bead.id) ?? 'none'}]` : '(no bead)';
    out.push(`  ${dir}  ${branch ?? 'no branch'}  ${of}`, ...lines);
    if (lines.length > 0) problems++;
  }
  if (out.length === 0 || (problems === 0 && opts.quiet)) return '';
  return [problems === 0 ? 'Worktrees: no drift.' : `Worktrees: ${problems} with drift. Fix with git branch -m, bd update --add-label branch:<name>, or commit and push.`, ...out].join('\n');
}
