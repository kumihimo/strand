import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Ctx } from '../cli/ctx.ts';
import { BdError, beadsFailed } from '../core/bd.ts';
import { addComment, closeWontDo, deleteBead, reopenBead } from '../core/bead-actions.ts';
import { ActionError, BEAD_ID, linkProblem, NO_SUCH_ID, type LinkEdit } from '../core/bead-rules.ts';
import { PlanError, closeContainer, deleteContainer, placeBeads } from '../core/containers.ts';
import { addLink, removeLink } from '../core/relations.ts';
import type { CockpitTerminals } from '../host/client.ts';
import type { WorkQueue } from './queue-runner.ts';
import type { CockpitModel } from './server.ts';
import { afterWrite, containerLive } from './shared-actions.ts';
import type { Turns } from './turns.ts';

const STATUS: Record<ActionError['code'], number> = { 'not-found': 404, refused: 409, invalid: 400 };

const bodyOf = (b: unknown): Record<string, unknown> => (typeof b === 'object' && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : {});

/** The bindings left bound are worth a line; the action itself has happened. */
const warned = <T extends object>(r: T, failed: number, verb: string, unarchived = 0) => {
  const warning = afterWrite(verb, { failed, unarchived });
  return warning ? { ...r, warning } : r;
};

/**
 * The bead actions the cockpit was missing: delete, links, comments, close as won't do, reopen; and for
 * epics and milestones close, delete and which beads are in one (`src/core/containers.ts`). The rules live
 * in `src/core/bead-rules.ts`. Live terminals come from the terminal manager: the client's idea of "no session" is
 * not trusted. Every id is checked against BEAD_ID before it can reach bd.
 */
export function registerBeadActionRoutes(
  app: FastifyInstance,
  model: CockpitModel,
  ctx: Ctx,
  terminals: Pick<CockpitTerminals, 'liveFor'> | undefined,
  queue: Pick<WorkQueue, 'remove'> | undefined,
  turns: Turns,
): void {
  const live = async (id: string) => ({ hasLiveTerminal: (await terminals?.liveFor(id)) !== undefined });

  /** Run one write: a refusal gets its status, a bd failure 503, and the model is always invalidated. */
  const write = async (reply: FastifyReply, f: () => Promise<unknown>) => {
    try {
      return await f();
    } catch (e) {
      // Not a refusal: the engineer has to be asked, or asked again, about what is there now.
      if (e instanceof PlanError) return reply.code(409).send({ error: e.message, plan: e.plan });
      if (e instanceof ActionError) return reply.code(STATUS[e.code]).send({ error: e.message });
      if (e instanceof BdError) return reply.code(503).send({ error: beadsFailed(e.firstStderrLine) });
      throw e;
    } finally {
      model.invalidate();
    }
  };

  /** Run one action on the bead in the URL: a malformed id is 404 before anything runs. */
  const act = async (req: { params: unknown }, reply: FastifyReply, f: (id: string) => Promise<unknown>) => {
    const id = (req.params as { id: string }).id;
    if (!BEAD_ID.test(id)) return reply.code(404).send({ error: NO_SUCH_ID });
    return write(reply, () => f(id));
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

  // An epic or a milestone. In turn with its manager chat, so that no chat starts while it goes.
  for (const verb of ['close', 'delete'] as const) {
    app.post(`/api/containers/:id/${verb}`, (req, reply) =>
      act(req, reply, (id) =>
        turns(id, async () => {
          const { token } = bodyOf(req.body);
          if (token !== undefined && typeof token !== 'string') throw new ActionError('invalid', 'The answer to the question is missing. Try again.');
          const o = { token, live: await containerLive(terminals, id) };
          if (verb === 'close') {
            const { failed } = await closeContainer(ctx, id, o);
            await queue?.remove(id);
            return warned({ closed: true }, failed, 'Closed');
          }
          const { failed, unarchived } = await deleteContainer(ctx, id, o);
          await queue?.remove(id);
          return warned({ deleted: true }, failed, 'Deleted', unarchived);
        }),
      ),
    );
  }

  // Put beads in an epic or a milestone, or take them out (null).
  for (const kind of ['epic', 'milestone'] as const) {
    app.post(`/api/${kind}s/assign`, (req, reply) =>
      write(reply, async () => {
        const b = bodyOf(req.body);
        if (b[kind] === undefined) throw new ActionError('invalid', `Choose ${kind === 'epic' ? 'an epic' : 'a milestone'}.`);
        return placeBeads(ctx, kind, { ids: b.ids, into: b[kind], from: b.from });
      }),
    );
  }
}
