import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../cli/ctx.ts';
import { ActionError } from '../core/bead-rules.ts';
import { CHAT_MODES, CHAT_RESUME_MAX, WORKSPACE_SCOPE, chatKey, chatOf, isScope, type ChatMode, type ChatTarget } from '../core/chats.ts';
import { BdError } from '../core/bd.ts';
import { SESSION_ID } from '../core/naming.ts';
import { releaseChat } from '../core/release.ts';
import { managerFor, managerSessions } from '../core/sessions.ts';
import { loadSnapshot } from '../core/snapshot.ts';
import { TerminalBusyError, TerminalLimitError, oneLine, type TerminalInfo } from '../host/terminal-api.ts';
import { HostSkewError, type CockpitTerminals } from '../host/client.ts';

/** What `GET /api/chats/:scope` answers: the live terminal, if any, and the sessions Resume offers, newest first. */
export type ChatState = { terminal?: TerminalInfo; sessions: { sessionId: string; startedAt: string; endedAt?: string }[] };

type Body = { mode: ChatMode; sessionId?: string };

/** The session request, or the reason it is refused. Only `mode` and, for resume, `sessionId` are accepted. */
function parseBody(b: unknown): Body | string {
  if (typeof b !== 'object' || b === null || Array.isArray(b)) return 'body must be { mode, sessionId? }';
  const o = b as Record<string, unknown>;
  // Never echo the key back: it is whatever the caller sent.
  for (const k of Object.keys(o)) if (k !== 'mode' && k !== 'sessionId') return 'unknown field in body';
  if (typeof o.mode !== 'string' || !(CHAT_MODES as readonly string[]).includes(o.mode)) return 'mode must be start or resume';
  if (o.mode === 'start') return o.sessionId === undefined ? { mode: 'start' } : 'sessionId is only for resume';
  if (typeof o.sessionId !== 'string' || !SESSION_ID.test(o.sessionId)) return 'resume needs a session id';
  return { mode: 'resume', sessionId: o.sessionId };
}

/**
 * Manager chat routes (ADR 0041). What reaches `start` is checked here first: the scope is `workspace` or an open
 * epic or milestone of the tracker, the mode is one of a fixed list, and a session to resume is one of that chat.
 * The folder is the configured workspace root. Stop is `DELETE /api/terminals/:tid`, as for any terminal.
 */
export function registerChatRoutes(app: FastifyInstance, ctx: Ctx, terminals: CockpitTerminals | undefined): void {
  /** The last start or release of each chat: they run one after the other, so a release never meets a start half way. */
  const turns = new Map<string, Promise<unknown>>();
  const inTurn = <T>(scope: string, f: () => Promise<T>): Promise<T> => {
    const p = (turns.get(scope) ?? Promise.resolve()).then(f, f);
    const settled = p.catch(() => undefined).then(() => void (turns.get(scope) === settled && turns.delete(scope)));
    turns.set(scope, settled);
    return p;
  };
  const scopeOf = (req: { params: unknown }): string | undefined => {
    const { scope } = req.params as { scope: string };
    return isScope(scope) ? scope : undefined;
  };
  const notFound = { error: 'chat not found' };

  app.get('/api/chats/:scope', async (req, reply) => {
    const scope = scopeOf(req);
    if (scope === undefined) return reply.code(404).send(notFound);
    const at = (e: { startedAt: string; endedAt?: string }) => e.endedAt ?? e.startedAt;
    const sessions = managerSessions(ctx.config.trackerDir, scope)
      .filter((e) => !e.released)
      .sort((a, b) => at(b).localeCompare(at(a)))
      .slice(0, CHAT_RESUME_MAX)
      .map(({ sessionId, startedAt, endedAt }) => ({ sessionId, startedAt, endedAt }));
    const state: ChatState = { terminal: await terminals?.liveFor(chatKey(scope)), sessions };
    return state;
  });

  app.post('/api/chats/:scope/session', async (req, reply) => {
    const scope = scopeOf(req);
    if (scope === undefined) return reply.code(404).send(notFound);
    const body = parseBody(req.body);
    if (typeof body === 'string') return reply.code(400).send({ error: body });
    if (!terminals) return reply.code(503).send({ error: 'terminals are not available' });
    let chat: ChatTarget = { kind: 'workspace', scope: WORKSPACE_SCOPE };
    let title: string | undefined;
    if (scope !== WORKSPACE_SCOPE) {
      try {
        const found = chatOf(await loadSnapshot(ctx.beads), scope);
        chat = { kind: found.kind, scope: found.scope };
        title = found.title;
      } catch (e) {
        if (e instanceof BdError) return reply.code(503).send({ error: `Beads unavailable: ${e.firstStderrLine}` });
        if (e instanceof ActionError) return reply.code(e.code === 'not-found' ? 404 : 409).send({ error: e.message });
        throw e;
      }
    }
    return inTurn(scope, async () => {
      if (body.sessionId !== undefined) {
        const e = managerFor(ctx.config.trackerDir, body.sessionId);
        if (e?.scope !== scope) return reply.code(404).send({ error: 'that session is not one of this chat' });
        if (e.released) return reply.code(409).send({ error: 'that session was released; start a new chat' });
      }
      try {
        const terminal = await terminals.start({ chat, mode: body.mode, cwd: ctx.config.workspaceRoot, sessionId: body.sessionId, title });
        return reply.code(201).send({ terminal });
      } catch (e) {
        if (e instanceof TerminalLimitError || e instanceof TerminalBusyError || e instanceof HostSkewError) return reply.code(409).send({ error: e.message });
        // The host or the pty could not start it: the pane shows why.
        ctx.err(`cockpit: the chat for ${scope} did not start: ${oneLine(e)}`);
        return reply.code(503).send({ error: `could not start the terminal: ${oneLine(e)}` });
      }
    });
  });

  app.post('/api/chats/:scope/release', async (req, reply) => {
    const scope = scopeOf(req);
    if (scope === undefined) return reply.code(404).send(notFound);
    return inTurn(scope, async () => {
      // Ask the terminal manager: the client's idea of "stopped" is not trusted.
      if (await terminals?.liveFor(chatKey(scope))) return reply.code(409).send({ error: 'stop the chat first: it has a live session' });
      const { failed } = await releaseChat(ctx.config.trackerDir, scope, { vcs: ctx.config.artefactsVcs, env: ctx.env });
      return failed > 0 ? { released: true, warning: `Released. ${failed} transcript(s) could not be archived now; strand archive tries again.` } : { released: true };
    });
  });
}
