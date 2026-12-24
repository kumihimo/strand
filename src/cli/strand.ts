#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { applyLegacyEnv } from '../core/config.ts';
import { ToolMissingError } from '../core/exec.ts';
import { buildCtx, type Ctx } from './ctx.ts';
import { sentence } from '../core/names.ts';

type Command = (args: string[], ctx: Ctx) => Promise<number>;

/** A command with `needsCtx = false` runs without loading the config, bd or the keychain. */
const COMMANDS: Record<string, () => Promise<{ main: Command; needsCtx?: boolean }>> = {
  new: () => import('./commands/new.ts'),
  work: () => import('./commands/work.ts'),
  worktree: () => import('./commands/worktree.ts'),
  manage: () => import('./commands/manage.ts'),
  tui: () => import('./commands/tui.ts'),
  approve: () => import('./commands/approve.ts'),
  review: () => import('./commands/review.ts'),
  criteria: () => import('./commands/criteria.ts'),
  pr: () => import('./commands/pr.ts'),
  none: () => import('./commands/none.ts'),
  audit: () => import('./commands/audit.ts'),
  keep: () => import('./commands/keep.ts'),
  brief: () => import('./commands/brief.ts'),
  archive: () => import('./commands/archive.ts'),
  migrate: () => import('./commands/migrate.ts'),
  'migrate-prefix': () => import('./commands/migrate-prefix.ts'),
};

const USAGE = `usage: strand <command> [options]

  new "<title>" --type <t> [--priority n] [--repo <name>] [--context <folder>]... [--parent <id>] [--milestone <id>]
      [--description <text>] [--acceptance <text>] [--description-file <path>] [--acceptance-file <path>] [--json]
      File a bead. --description is its story ("As <role>, I want ..., so that ..."), --acceptance its criteria,
      a line each: "- [ ] <text> (check: <command>)".
  work <bead-id> [--specify] [--resume <session-id> | --session-id <session-id>] [--format <spec-format>] [--json]
      Start or resume a session on a bead.
  worktree <bead-id>
      Make the bead's git worktree and print its folder.
  manage [--epic <id> | --milestone <id>] [--resume <session-id> | --session-id <session-id>] [--json]
      A manager chat for the workspace, an epic or a milestone.
  tui
      The Board, Epics and Milestones in this terminal. ? lists the keys.
  approve <bead-id>
      Approve the spec of a bead.
  review show <bead-id> [--json]
      The tier, what it costs and the findings.
  review start <bead-id> [--tier standard | deep]
      Agents review the pull request, which costs money. Ctrl+C stops them.
  review stop <bead-id>
  review tier <bead-id> none | standard | deep
  criteria accept <bead-id>
      Accept criteria that changed after approval.
  pr <bead-id> --title <title> (--body <text> | --body-file <file>) [--base <branch>] [--json]
      Open the pull request of a bead.
  none
      Work without a bead in this session.
  audit [<repo>]
      Compare branches and worktrees with their beads.
  keep <bead-id> <scratch-file>
      Move a scratch file to the artefacts of a bead.
  brief [--json]
      What needs you, what is ready and what is blocked.
  archive [--json]
      Archive the transcripts of ended sessions, and remove worktrees that are done.
  migrate [--apply] [--json]
      Bring an older tracker up to date. A dry run without --apply.
  migrate-prefix <old> <new> [--apply] [--json]
      Move Strand's files to the new ids after bd rename-prefix. A dry run without --apply.`;

/** The one-line message printed after `error: `. The message of a missing tool ends with what to do. */
export function errorMessage(e: unknown): string {
  if (e instanceof ToolMissingError) {
    return e.message.endsWith(e.hint) ? e.message : `${sentence(e.message)} ${e.hint}`;
  }
  return e instanceof Error ? e.message : String(e);
}

/** Dispatch one command; every failure becomes a single `error: …` line and exit code 1. */
export async function runCli(argv: string[], ctx?: Ctx): Promise<number> {
  const [name, ...rest] = argv;
  const err = ctx?.err ?? ((s: string) => process.stderr.write(s + '\n'));
  try {
    if (name === undefined) throw new Error('Name a command. Run strand help for the list.');
    if (name === 'help' || name === '--help' || name === '-h') {
      (ctx?.out ?? ((s: string) => process.stdout.write(s + '\n')))(USAGE);
      return 0;
    }
    const load = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
    if (!load) throw new Error(`There is no command ${name}. Run strand help for the list.`);
    const mod = await load();
    const out = (s: string) => void process.stdout.write(s + '\n');
    return await mod.main(rest, ctx ?? (mod.needsCtx === false ? ({ out, err } as Ctx) : buildCtx()));
  } catch (e) {
    err(`error: ${errorMessage(e).split(/\r?\n/)[0]}`);
    return 1;
  }
}

function isEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  // SDLC_* still works for one release (ADR 0021); child processes see the STRAND_* names too.
  applyLegacyEnv(process.env);
  process.exitCode = await runCli(process.argv.slice(2));
}
