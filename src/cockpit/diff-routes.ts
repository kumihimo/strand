import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../cli/ctx.ts';
import { repoPath } from '../cli/commands/work.ts';
import { BdError, beadsFailed } from '../core/bd.ts';
import { BEAD_ID, NO_SUCH_ID, noBead } from '../core/bead-rules.ts';
import { DIFF_KINDS, DiffError, beadDiff, type DiffKind } from '../core/diff.ts';
import { branchesOf, repoOf } from '../core/facts.ts';
import { beadMode, existingWorktree } from '../core/worktree.ts';

/**
 * The git diff of a bead's work (ADR 0042). A request names the bead and which diff, both checked here. The folder
 * (the repo's, or the bead's own worktree) and the branches come from the bead, and nothing from the request reaches a command line but the bead id.
 */
export function registerDiffRoutes(app: FastifyInstance, ctx: Ctx): void {
  app.get('/api/beads/:id/diff/:which', async (req, reply) => {
    const { id, which } = req.params as { id: string; which: string };
    if (!BEAD_ID.test(id)) return reply.code(404).send({ error: NO_SUCH_ID });
    if (!(DIFF_KINDS as readonly string[]).includes(which)) return reply.code(404).send({ error: 'There is no such diff.' });
    try {
      const bead = await ctx.beads.show(id);
      const worktree = beadMode(ctx.config, bead) === 'worktree' ? (existingWorktree(ctx.config, bead.id) ?? null) : undefined;
      return await beadDiff({ labels: bead.labels, repo: repoOf(bead), branches: branchesOf(bead.labels), dir: repoPath(ctx.config.workspaceRoot, bead), worktree }, which as DiffKind);
    } catch (e) {
      if (e instanceof BdError) {
        if (/no issue found matching/.test(e.message + e.stderr)) return reply.code(404).send({ error: noBead(id) });
        return reply.code(503).send({ error: beadsFailed(e.firstStderrLine) });
      }
      if (e instanceof DiffError) {
        ctx.err(`cockpit: diff of ${id}: ${e.message}`);
        return reply.code(500).send({ error: e.message });
      }
      throw e;
    }
  });
}
