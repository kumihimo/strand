import { createReadStream } from 'node:fs';
import { basename } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../cli/ctx.ts';
import { NOTE_PROBLEM, SpecProblemsError, requestChanges } from '../core/approve.ts';
import { BdError, beadsFailed } from '../core/bd.ts';
import { ActionError, NO_SUCH_ID, noBead } from '../core/bead-rules.ts';
import { BEAD_ID, createBead } from '../core/create-bead.ts';
import { releaseClaim } from '../core/release.ts';
import { StaleEditError, editBead, editProblem, type BeadEdit } from '../core/edit-bead.ts';
import type { RepoCache } from '../core/repos.ts';
import { checkUrl, contentTypeFor, resolveArtefact } from './actions.ts';
import { openTarget, type TargetOpener } from './open.ts';
import { APPROVED_LINE, STALE, afterWrite, approveShown, changesLine, typeInto } from './shared-actions.ts';
import type { CockpitTerminals } from '../host/client.ts';
import type { CockpitModel } from './server.ts';

/** Register the read-only JSON API over the model. */
export function registerReadRoutes(app: FastifyInstance, model: CockpitModel): void {
  app.get('/api/board', async () => model.board());
  app.get('/api/beads/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    // Never forward or echo odd input (`--help`, long strings) to bd.
    if (!BEAD_ID.test(id)) return reply.code(404).send({ error: NO_SUCH_ID });
    return model.detail(id);
  });
  app.get('/api/epics', async () => model.epics());
  app.get('/api/epics/:id/tree', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!BEAD_ID.test(id)) return reply.code(404).send({ error: 'No epic has this id.' });
    return model.epicTree(id);
  });
  app.get('/api/milestones', async () => model.milestones());
  app.get('/api/starts', async () => model.starts());
}

const STATUS: Record<ActionError['code'], number> = { 'not-found': 404, refused: 409, invalid: 400 };

const asObject = (b: unknown): Record<string, unknown> => (typeof b === 'object' && b !== null && !Array.isArray(b) ? (b as Record<string, unknown>) : {});

/** Write and launch endpoints: approve, create, open, artefact bytes. */
export function registerActionRoutes(
  app: FastifyInstance,
  model: CockpitModel,
  ctx: Ctx,
  repos: RepoCache,
  opener?: TargetOpener,
  terminals?: Pick<CockpitTerminals, 'typeLine' | 'liveFor'>,
): void {
  // The repo list, read at startup and held in memory; refresh reads the workspace again.
  app.get('/api/repos', async () => repos.list());
  app.post('/api/repos/refresh', async () => repos.refresh());

  app.post('/api/beads/:id/approve', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!BEAD_ID.test(id)) return reply.code(404).send({ error: NO_SUCH_ID });
    // The version the engineer looked at. Optional, so other callers are unchanged; when sent, a bead that
    // moved since (Claude rewrote the criteria beside the button) is not approved.
    const { version } = asObject(req.body);
    if (version !== undefined && (typeof version !== 'string' || !version)) return reply.code(400).send({ error: 'The version must be text.' });
    try {
      const r = await approveShown(ctx, id, version);
      const typed = await typeInto(ctx, terminals, id, APPROVED_LINE);
      return r.warn ? { approved: true, warn: r.warn, typed } : { approved: true, typed };
    } catch (e) {
      if (e instanceof StaleEditError) return reply.code(409).send({ error: STALE, current: await model.detail(id) });
      if (e instanceof BdError && /no issue found matching/.test(e.message + e.stderr)) return reply.code(404).send({ error: noBead(id) });
      if (e instanceof SpecProblemsError) return reply.code(409).send({ error: e.message });
      if (e instanceof ActionError) return reply.code(STATUS[e.code]).send({ error: e.message });
      throw e;
    } finally {
      model.invalidate();
    }
  });

  app.post('/api/beads/:id/release', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!BEAD_ID.test(id)) return reply.code(404).send({ error: NO_SUCH_ID });
    try {
      // Ask the terminal manager: the client's idea of "no session" is not trusted.
      const { failed } = await releaseClaim(ctx, id, { hasLiveTerminal: (await terminals?.liveFor(id)) !== undefined });
      const warning = afterWrite('Released', { failed });
      return warning ? { released: true, warning } : { released: true };
    } catch (e) {
      if (e instanceof ActionError) return reply.code(STATUS[e.code]).send({ error: e.message });
      throw e;
    } finally {
      model.invalidate();
    }
  });

  app.put('/api/beads/:id', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!BEAD_ID.test(id)) return reply.code(404).send({ error: NO_SUCH_ID });
    const b = asObject(req.body);
    const edit: BeadEdit = {};
    for (const k of ['title', 'description', 'acceptance', 'design', 'type', 'priority', 'parent', 'due', 'repo', 'context', 'milestone', 'colour'] as const) {
      if (b[k] !== undefined) (edit as Record<string, unknown>)[k] = b[k];
    }
    try {
      if (typeof b.version !== 'string' || !b.version) return reply.code(400).send({ error: 'The version is missing. Open the bead again.' });
      const bad = editProblem(edit);
      if (bad) return reply.code(400).send({ error: bad });
      const { changed, rebaselined, warning } = await editBead(ctx, id, edit, { version: b.version, known: repos.list().repos });
      return warning ? { changed, rebaselined, warning } : { changed, rebaselined };
    } catch (e) {
      if (e instanceof StaleEditError) {
        model.invalidate();
        return reply.code(409).send({ error: STALE, current: await model.detail(id) });
      }
      if (e instanceof BdError) {
        if (/no issue found matching/.test(e.message + e.stderr)) return reply.code(404).send({ error: noBead(id) });
        // bd refused the engineer's input (an unknown parent): its own reason. Any other bd trouble is not their doing.
        if (/parent issue .* not found/.test(e.stderr)) return reply.code(400).send({ error: e.firstStderrLine });
        return reply.code(503).send({ error: beadsFailed(e.firstStderrLine) });
      }
      if (e instanceof ActionError) return reply.code(STATUS[e.code]).send({ error: e.message });
      throw e;
    } finally {
      model.invalidate();
    }
  });

  app.post('/api/beads/:id/request-changes', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    if (!BEAD_ID.test(id)) return reply.code(404).send({ error: NO_SUCH_ID });
    const { note } = asObject(req.body);
    if (typeof note !== 'string' || note.length < 1 || note.length > 2000) {
      return reply.code(400).send({ error: NOTE_PROBLEM });
    }
    try {
      await requestChanges(ctx, id, note);
      return { ok: true, typed: await typeInto(ctx, terminals, id, changesLine(note)) };
    } catch (e) {
      if (e instanceof BdError && /no issue found matching/.test(e.message + e.stderr)) return reply.code(404).send({ error: noBead(id) });
      throw e;
    } finally {
      model.invalidate();
    }
  });

  app.post('/api/beads', async (req, reply) => {
    const b = asObject(req.body);
    let bead;
    try {
      bead = await createBead(
        ctx,
        {
          title: b.title,
          type: b.type,
          priority: b.priority,
          repo: b.repo,
          context: b.context,
          parent: b.parent,
          description: b.description,
          acceptance: b.acceptance,
          milestone: b.milestone,
          due: b.due,
          colour: b.colour,
        },
        repos.list().repos,
      );
    } catch (e) {
      if (e instanceof ActionError) return reply.code(e.code === 'invalid' ? 400 : STATUS[e.code]).send({ error: e.message });
      // bd refused (unknown parent, bad input): its own reason, not a 500.
      if (e instanceof BdError) return reply.code(400).send({ error: e.firstStderrLine });
      throw e;
    } finally {
      model.invalidate();
    }
    const { id, title, issue_type, priority, labels } = bead;
    return reply.code(201).send({ id, title, type: issue_type, priority, labels });
  });

  app.post('/api/open', async (req, reply) => {
    const b = asObject(req.body);
    const hasPath = b.path !== undefined;
    const hasUrl = b.url !== undefined;
    if (hasPath === hasUrl) return reply.code(400).send({ error: 'Give a path or a url, not both.' });
    let target: string;
    try {
      if (hasUrl) {
        if (typeof b.url !== 'string') return reply.code(400).send({ error: 'The url must be text.' });
        target = checkUrl(b.url).href;
      } else {
        if (typeof b.path !== 'string' || typeof b.beadId !== 'string') return reply.code(400).send({ error: 'A path needs a bead id.' });
        target = resolveArtefact(ctx.config.trackerDir, b.beadId, b.path, { forOpen: true });
      }
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'This file cannot be opened.' });
    }
    try {
      await openTarget(target, opener);
    } catch {
      return reply.code(500).send({ error: 'The program for this could not be started. Open it yourself.' });
    }
    return { ok: true };
  });

  app.get('/api/beads/:id/artefact', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const rel = (req.query as { rel?: unknown }).rel;
    let file: string;
    try {
      file = resolveArtefact(ctx.config.trackerDir, id, typeof rel === 'string' ? rel : '');
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : 'This file cannot be opened.' });
    }
    const type = contentTypeFor(file);
    reply.header('content-type', type).header('content-disposition', 'inline').header('x-content-type-options', 'nosniff');
    // A mockup (or SVG) must not run scripts with the cockpit's origin; only the cockpit itself may frame it.
    const sandbox = type === 'text/html' || type === 'image/svg+xml' ? 'sandbox; ' : '';
    reply.header('content-security-policy', `${sandbox}frame-ancestors 'self'`).header('x-frame-options', 'SAMEORIGIN');
    return reply.send(createReadStream(file));
  });
}
