import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { parseArgs } from 'node:util';
import { archivePending } from '../../core/archive.ts';
import { loadSnapshot } from '../../core/snapshot.ts';
import { worktreesRoot } from '../../core/worktree.ts';
import { sweepWorktrees } from '../../core/worktree-git.ts';
import type { Ctx } from '../ctx.ts';

/**
 * `strand archive`: archive every ended, unarchived session transcript into the tracker, then remove the worktrees of
 * closed beads (ADR 0043). SessionStart runs it detached, so neither holds up a hook.
 */
export async function main(args: string[], ctx: Ctx): Promise<number> {
  const { values } = parseArgs({ args, options: { json: { type: 'boolean' } } });
  const archived = await archivePending(ctx.config.trackerDir, {
    vcs: ctx.config.artefactsVcs,
    comment: (id, text) => ctx.beads.comment(id, text),
  });
  const { removed, kept } = existsSync(worktreesRoot(ctx.config.workspaceRoot))
    ? await sweepWorktrees(ctx.config, (await loadSnapshot(ctx.beads)).beads)
    : { removed: [], kept: [] };
  if (values.json) ctx.out(JSON.stringify({ archived, ...(removed.length ? { removed } : {}), ...(kept.length ? { kept } : {}) }));
  else if (archived.length === 0) ctx.out('Nothing to archive.');
  else for (const p of archived) ctx.out(p);
  if (!values.json) {
    for (const r of removed) {
      ctx.out(`Removed worktree ${r.dir}`);
      if (r.saved) ctx.out(`  ${r.saved} line${r.saved === 1 ? '' : 's'} of commits on no branch kept under refs/strand/${basename(r.dir)}/`);
      if (r.ignored.length) ctx.out(`  Went with it, ignored by Git: ${r.ignored.join(', ')}`);
    }
    for (const k of kept) ctx.out(`Kept worktree ${k.dir}: ${k.reason}`);
  }
  return 0;
}
