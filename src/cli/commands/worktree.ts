import { parseArgs } from 'node:util';
import { loadSnapshot } from '../../core/snapshot.ts';
import { beadMode } from '../../core/worktree.ts';
import type { Ctx } from '../ctx.ts';
import { beadFolder } from './work.ts';

/**
 * `strand worktree <id>`: make the bead's git worktree unless it is there, and print its folder. `strand work` does
 * this itself; this is for a session that something else started, and for the children of an approved epic.
 */
export async function main(args: string[], ctx: Ctx): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
  const id = positionals[0];
  if (!id || positionals.length > 1) throw new Error('usage: strand worktree <bead-id>');
  const bead = (await loadSnapshot(ctx.beads)).beads.get(id);
  if (!bead) throw new Error(`bead ${id} not found`);
  if (bead.status === 'closed') throw new Error(`bead ${id} is closed`);
  if (beadMode(ctx.config, bead) !== 'worktree' && ctx.config.branches !== 'worktree') {
    throw new Error('branches are made with GitButler here. Choose Git worktrees under Branches in Settings to use them');
  }
  // A bead whose branch was made in GitButler moves over only when asked to, which this is.
  ctx.out(await beadFolder(ctx, bead, 'worktree'));
  return 0;
}
