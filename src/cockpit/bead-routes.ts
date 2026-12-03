import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Ctx } from '../cli/ctx.ts';
import { BdError } from '../core/bd.ts';
import { addComment, closeWontDo, deleteBead, reopenBead } from '../core/bead-actions.ts';
import { ActionError, BEAD_ID, linkProblem, type LinkEdit } from '../core/bead-rules.ts';
import { addLink, removeLink } from '../core/relations.ts';
import type { CockpitTerminals } from '../host/client.ts';
import type { WorkQueue } from './queue-runner.ts';
import type { CockpitModel } from './server.ts';

const STATUS: Record<ActionError['code'], number> = { 'not-found': 404, refused: 409, invalid: 400 };

const bodyOf = (b: unknown): Record<string, unknown> => (typeof b === 'object' && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : {});

/** The bindings left bound are worth a line; the action itself has happened. */
const warned = <T extends object>(r: T, failed: number, verb: string) =>
  failed > 0 ? { ...r, warning: `${verb}. ${failed} session binding(s) could not be cleared.` } : r;

/**
 * The bead actions the cockpit was missing: delete, links, comments, close as won't do and reopen. The rules live
 * in `src/core/bead-rules.ts`. Live terminals come from the terminal manager: the client's idea of "no session" is
 * not trusted. Every id is checked against BEAD_ID before it can reach bd.
 */
export function registerBeadActionRoutes(
  app: FastifyInstance,
  model: CockpitModel,
  ctx: Ctx,
  terminals?: Pick<CockpitTerminals, 'liveFor'>,
  queue?: Pick<WorkQueue, 'remove'>,
): void {
  const live = async (id: string) => ({ hasLiveTerminal: (await terminals?.liveFor(id)) !== undefined });

  /** Run one action on the bead in the URL: a malformed id is 404, a refusal its status, the model is always invalidated. */
  const act = async (req: { params: unknown }, reply: FastifyReply, f: (id: string) => Promise<unknown>) => {
    const id = (req.params as { id: string }).id;
    if (!BEAD_ID.test(id)) return reply.code(404).send({ error: 'bead not found' });
    try {
      return await f(id);
    } catch (e) {
      if (e instanceof ActionError) return reply.code(STATUS[e.code]).send({ error: e.message });
      if (e instanceof BdError) return reply.code(503).send({ error: `Beads unavailable: ${e.firstStderrLine}` });
      throw e;
    } finally {
      model.invalidate();
    }
  };

  app.delete('/api/beads/:id', (req, reply) =>
    act(req, reply, async (id) => {
      const { failed } = await deleteBead(ctx, id, await live(id));
      await queue?.remove(id);
      return warned({ deleted: true }, failed, 'Deleted');
    }),
  );

  app.post('/api/beads/:id/links', (req, reply) =>
    act(req, reply, async (id) => {
      const b = bodyOf(req.body);
      const bad = linkProblem(id, b);
      if (bad) throw new ActionError('invalid', bad);
      const { action, kind, target } = b as LinkEdit;
      await (action === 'add' ? addLink : removeLink)(ctx, id, { kind, target });
      return { ok: true };
    }),
  );

  app.post('/api/beads/:id/comments', (req, reply) =>
    act(req, reply, async (id) => {
      await addComment(ctx, id, bodyOf(req.body).text as string);
      return { ok: true };
    }),
  );

  app.post('/api/beads/:id/close', (req, reply) =>
    act(req, reply, async (id) => {
      const { failed } = await closeWontDo(ctx, id, bodyOf(req.body).reason as string, await live(id));
      await queue?.remove(id);
      return warned({ closed: true }, failed, 'Closed');
    }),
  );

  app.post('/api/beads/:id/reopen', (req, reply) => act(req, reply, (id) => reopenBead(ctx, id)));
}
