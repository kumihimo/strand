import { randomBytes } from 'node:crypto';
import { createServer, type Server, type Socket } from 'node:net';
import { isChatTarget, type ChatMode, type ChatTarget } from '../core/chats.ts';
import { validCols, validRows } from '../core/naming.ts';
import { MessageRefusal, MessageRouter } from './messages.ts';
import { encodeBinary, encodeJson, FROZEN_OPS, MAX_FRAME, PROTOCOL, serverHandshake, type Frame, type FrameSource, type HostEvent } from './protocol.ts';
import type { IdleRequest } from './terminal-api.ts';
import {
  MAX_INPUT_BYTES,
  TerminalBusyError,
  TerminalInputError,
  TerminalLimitError,
  oneLine,
  type LiveSession,
  type TerminalMode,
  type Terminals,
} from './terminals.ts';

/** A stream viewer whose socket holds more unsent output than this is closed; it reattaches and gets the scrollback. */
export const MAX_UNSENT_BYTES = 2 * 1024 * 1024;
/** Open stream connections per terminal. */
export const MAX_VIEWERS = 8;

/** The error codes a control response may carry. */
export type HostErrorCode = 'invalid' | 'busy' | 'limit' | 'unknown' | 'stopping';

/** Options for {@link createHostServer}. */
export type HostServerOptions = {
  terminals: Terminals;
  /** The host key (64 hex) for the `control` and `stream:*` roles. */
  key: string;
  /** The host id (32 hex), passed to each session and answered to `ping`. */
  hostId: string;
  /** The socket path or pipe name the server listens on, passed to each session. */
  pipe: string;
  /** The live terminal limit, read on each start. A throw keeps the last limit. */
  maxSessions?: () => number;
  /** One line per event. Never given session input, output or a secret. */
  log: (line: string) => void;
  /** Called after a session starts and after one ends. */
  onSessionsChanged?: () => void;
  /** The host's version, sent in its handshake. */
  version?: string;
  /**
   * End host: called for each `end`, after starts are refused; its counts are the answer. Without it `end` is
   * refused.
   */
  onEnd?: () => Promise<{ ended: number; killed: number }>;
  /** Called once an answer to `end` is written, or could not be: the host stops. */
  onEndAnswered?: () => void;
  /** The protocol this host speaks (default PROTOCOL); a test seam for version skew. */
  protocol?: number;
};

/** The running server: listen on `server`, then `close()` to end every connection and stop listening. */
export type HostServer = {
  server: Server;
  close(): Promise<void>;
  /** Every live session, for the journal. */
  liveSessions(): LiveSession[];
  /** Refuse every later start with code `stopping`: the host is shutting down. */
  refuseStarts(): void;
};

type Req = Record<string, unknown> & { id: number; op: string };
type Res = Record<string, unknown>;

/** A request refused with a code. The message is ours, never a value from the request. */
class Refusal extends Error {
  readonly code: HostErrorCode;
  constructor(code: HostErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

const str = (v: unknown): v is string => typeof v === 'string';

/** How long the answer to `end` may take to reach the client before the host stops anyway. */
const END_FLUSH_MS = 1000;
const CONTROL_OPS: readonly string[] = ['ping', 'list', 'end', 'start', 'stop', 'typeLine', 'typeIdle', 'write', 'resize', 'watch'];
/** The message ops, for the `session` role only (RFC 0005 section 8). */
const SESSION_OPS: readonly string[] = ['list_sessions', 'send_message', 'read_inbox'];

/** Refuse unless `o` has every key of `required` and no key outside `required` and `optional`. */
function shape(o: Record<string, unknown>, required: string[], optional: string[] = []): void {
  for (const k of Object.keys(o)) if (!required.includes(k) && !optional.includes(k)) throw new Refusal('invalid', 'unknown field');
  for (const k of required) if (!(k in o)) throw new Refusal('invalid', `missing ${k}`);
}

const list = (v: unknown): v is unknown[] => Array.isArray(v) && v.length > 0 && v.length <= 1000;

function isSession(v: unknown): boolean {
  const { sessionId, before } = (v ?? {}) as Record<string, unknown>;
  return str(sessionId) && (before === undefined || Number.isFinite(before));
}

function need(ok: boolean, what: string): void {
  if (!ok) throw new Refusal('invalid', `bad ${what}`);
}

/**
 * The session host's server. Every connection starts with the handshake of RFC 0005 section 3.
 * Role `control` answers requests by id (a control client of another protocol only `list` and `end`), and after
 * `watch` also sends an `ended` event each time a session exits; role
 * `session` may only `list` and use the message ops (`list_sessions`, `send_message`, `read_inbox`, RFC 0005
 * section 8), always as the session its token names; role `stream:<terminal id>`
 * carries one terminal's output and input. Values reaching `Terminals.start` are checked there
 * (bead id, mode, session id, folder); this checks the request's shape.
 */
export function createHostServer(o: HostServerOptions): HostServer {
  const { terminals, log } = o;
  const sockets = new Set<Socket>();
  /** Session id to its token, for the life of its terminal. */
  const tokens = new Map<string, { token: string; terminalId: string }>();
  /** Open stream connections per terminal id. An entry goes when its count reaches 0. */
  const viewers = new Map<string, number>();
  /** Control connections that asked, with `watch`, to be told when a session ends. */
  const watchers = new Set<Socket>();
  /** Messages between sessions. It never sees `terminals`, so no message can reach a pty. */
  const messages = new MessageRouter();
  let refusing = false;

  /** Tell each watcher. A frame that cannot be written closes only that connection. */
  const tell = (event: HostEvent) => {
    for (const s of watchers) {
      try {
        if (!s.destroyed) s.write(encodeJson(event));
      } catch (e) {
        log(`closed a watcher: ${oneLine(e)}`);
        s.destroy();
      }
    }
  };

  const changed = () => {
    try {
      o.onSessionsChanged?.();
    } catch (e) {
      log(`recording the sessions failed: ${oneLine(e)}`);
    }
  };

  const secretFor = (role: string, sessionId?: string): string | undefined => {
    if (role !== 'session') return o.key;
    return sessionId === undefined ? undefined : tokens.get(sessionId)?.token;
  };

  function start(r: Req): Res {
    if (refusing) throw new Refusal('stopping', 'The session host is stopping. Try again in a moment.');
    // A bead's session, or a manager chat's. A host from before manager chats refuses `chat` as an unknown field.
    const chat = 'chat' in r;
    shape(r, ['id', 'op', chat ? 'chat' : 'beadId', 'mode', 'cwd'], ['sessionId', 'cols', 'rows', 'title']);
    if (chat) need(isChatTarget(r.chat), 'chat');
    else need(str(r.beadId), 'bead id');
    need(str(r.mode), 'mode');
    need(str(r.cwd), 'folder');
    // The title of the bead (a chat's epic or milestone), from the cockpit's snapshot: the host shows it beside the bead id on the session's messages
    // and never asks bd for it.
    if (r.title !== undefined) need(str(r.title), 'title');
    if (r.sessionId !== undefined) {
      need(str(r.sessionId), 'session id');
      if (r.mode !== 'resume') throw new Refusal('invalid', 'session id is only for resume');
    }
    if (r.cols !== undefined) need(validCols(r.cols), 'cols');
    if (r.rows !== undefined) need(validRows(r.rows), 'rows');
    if (o.maxSessions) {
      try {
        terminals.setMaxSessions(o.maxSessions());
      } catch (e) {
        log(`reading the session limit failed, keeping the last one: ${oneLine(e)}`);
      }
    }
    const token = randomBytes(32).toString('hex');
    const started = terminals.start({
      ...(chat ? { chat: r.chat as ChatTarget, mode: r.mode as ChatMode } : { beadId: r.beadId as string, mode: r.mode as TerminalMode }),
      cwd: r.cwd as string,
      sessionId: r.sessionId as string | undefined,
      cols: r.cols as number | undefined,
      rows: r.rows as number | undefined,
      env: { STRAND_HOST_PIPE: o.pipe, STRAND_HOST_ID: o.hostId, STRAND_SESSION_TOKEN: token },
    });
    const { sessionId, ...terminal } = started;
    // Watch for the end before the token is mapped, so a later throw cannot leave a token with no watcher.
    let exited = false;
    terminals.attach(
      terminal.id,
      () => {},
      (code) => {
        exited = true;
        if (tokens.get(sessionId)?.terminalId === terminal.id) {
          tokens.delete(sessionId);
          messages.remove(sessionId);
        }
        try {
          log(`terminal ${terminal.id} exited with code ${code}`);
        } catch {
          // The log is best effort.
        }
        changed();
        tell({ t: 'ended', terminalId: terminal.id });
      },
    );
    if (!exited) {
      tokens.set(sessionId, { token, terminalId: terminal.id });
      messages.add(sessionId, terminal.chat ?? terminal.beadId, r.title, chat);
    }
    log(`started terminal ${terminal.id} for ${terminal.beadId} (${terminal.mode})`);
    changed();
    return { terminal, sessionId };
  }

  function control(r: Req, socket: Socket): Res | Promise<Res> {
    switch (r.op) {
      case 'ping':
        shape(r, ['id', 'op']);
        return { pong: true, hostId: o.hostId };
      case 'watch':
        shape(r, ['id', 'op']);
        if (!watchers.has(socket)) {
          watchers.add(socket);
          socket.once('close', () => watchers.delete(socket));
        }
        return {};
      case 'list':
        shape(r, ['id', 'op']);
        return { terminals: terminals.list() };
      case 'end': {
        shape(r, ['id', 'op']);
        const onEnd = o.onEnd;
        if (!onEnd) throw new Refusal('invalid', 'this host cannot be ended');
        // No start from here on: the end must see every session there will be.
        refusing = true;
        return onEnd().then(({ ended, killed }) => ({ ended, killed }));
      }
      case 'start':
        return start(r);
      case 'stop': {
        shape(r, ['id', 'op', 'terminalId']);
        need(str(r.terminalId), 'terminal id');
        if (!terminals.get(r.terminalId as string)) throw new Refusal('unknown', 'unknown terminal');
        log(`stopping terminal ${r.terminalId as string}`);
        return { stopping: terminals.kill(r.terminalId as string) };
      }
      case 'typeLine': {
        shape(r, ['id', 'op', 'beadId', 'text']);
        need(str(r.beadId), 'bead id');
        need(str(r.text), 'text');
        return { count: terminals.typeLine(r.beadId as string, r.text as string) };
      }
      case 'typeIdle': {
        // An older host refuses this as an unknown op, and the news waits.
        shape(r, ['id', 'op', 'sessions', 'beadIds'], ['text', 'prompts', 'dialogs']);
        need(list(r.sessions) && r.sessions.every((x) => isSession(x)), 'sessions');
        need(list(r.beadIds) && r.beadIds.every(str), 'bead ids');
        if (r.text !== undefined) need(str(r.text), 'text');
        if (r.prompts !== undefined) need(Array.isArray(r.prompts) && r.prompts.every((t) => Number.isFinite(t)), 'times');
        if (r.dialogs !== undefined) need(Array.isArray(r.dialogs) && r.dialogs.every((d) => Number.isFinite(d?.at) && Number.isFinite(d?.over)), 'dialogs');
        const { sessions, beadIds, text, prompts, dialogs } = r as unknown as IdleRequest;
        const why = terminals.typeIdle({ sessions, beadIds, text, prompts, dialogs });
        return why === undefined ? { typed: true } : { typed: false, why };
      }
      case 'write': {
        shape(r, ['id', 'op', 'terminalId', 'data']);
        need(str(r.terminalId), 'terminal id');
        need(str(r.data), 'data');
        if (!terminals.write(r.terminalId as string, r.data as string)) throw new Refusal('unknown', 'unknown terminal');
        return {};
      }
      case 'resize': {
        shape(r, ['id', 'op', 'terminalId', 'cols', 'rows']);
        need(str(r.terminalId), 'terminal id');
        need(validCols(r.cols) && validRows(r.rows), 'size');
        if (!terminals.resize(r.terminalId as string, r.cols as number, r.rows as number)) {
          throw new Refusal('unknown', 'unknown terminal');
        }
        return {};
      }
      default:
        throw new Refusal('invalid', 'unknown op');
    }
  }

  /**
   * A message op of the session `sessionId`, the one its token proved. The body names no sender: the router adds
   * the sender's bead id and title from its own record.
   */
  function session(r: Req, sessionId: string): Res {
    switch (r.op) {
      case 'list':
        shape(r, ['id', 'op']);
        return { terminals: terminals.list() };
      case 'list_sessions':
        shape(r, ['id', 'op']);
        return { sessions: messages.peers(sessionId) };
      case 'send_message':
        shape(r, ['id', 'op', 'to', 'text']);
        need(str(r.to), 'bead id');
        need(str(r.text), 'text');
        messages.send(sessionId, r.to as string, r.text as string);
        return { queued: true };
      case 'read_inbox':
        shape(r, ['id', 'op']);
        return { messages: messages.take(sessionId) };
      default:
        throw new Refusal('invalid', CONTROL_OPS.includes(r.op) ? 'not allowed for a session' : 'unknown op');
    }
  }

  /** Answer one request. A refusal is logged by op and reason only: never text, data or a token. */
  function answer(r: Req, role: string, skewed: boolean, socket: Socket, sessionId?: string): Res | Promise<Res> {
    const known = CONTROL_OPS.includes(r.op) || SESSION_OPS.includes(r.op);
    const op = known ? r.op : 'request';
    const refused = (e: unknown): Res => {
      let code: HostErrorCode | undefined;
      if (e instanceof Refusal || e instanceof MessageRefusal) code = e.code;
      else if (e instanceof TerminalInputError) code = 'invalid';
      else if (e instanceof TerminalBusyError) code = 'busy';
      else if (e instanceof TerminalLimitError) code = 'limit';
      const reason = oneLine(e);
      log(`refused ${op}: ${reason}`);
      return code ? { id: r.id, ok: false, error: reason, code } : { id: r.id, ok: false, error: reason };
    };
    try {
      if (role === 'session') return { id: r.id, ok: true, ...session(r, sessionId!) };
      if (skewed && !FROZEN_OPS.includes(r.op)) throw new Refusal('invalid', 'not allowed for a client of another protocol');
      if (SESSION_OPS.includes(r.op)) throw new Refusal('invalid', 'only for a session');
      const res = control(r, socket);
      if (res instanceof Promise) return res.then((v) => ({ id: r.id, ok: true, ...v }), refused);
      return { id: r.id, ok: true, ...res };
    } catch (e) {
      return refused(e);
    }
  }

  /**
   * Write the answer to `end` and finish the connection, then tell the host it may stop; also when the connection
   * has gone. The host exits at once after this, and a Windows pipe destroyed with the answer still unread can lose
   * it. Finishing the connection waits there until the client has read it, for END_FLUSH_MS at most.
   */
  function answerEnd(socket: Socket, res: Res): void {
    let told = false;
    let limit: NodeJS.Timeout | undefined;
    const tell = () => {
      if (told) return;
      told = true;
      clearTimeout(limit);
      try {
        o.onEndAnswered?.();
      } catch (e) {
        log(`stopping after end failed: ${oneLine(e)}`);
      }
    };
    if (socket.destroyed) return tell();
    limit = setTimeout(tell, END_FLUSH_MS);
    socket.once('close', tell);
    try {
      socket.end(encodeJson(res), () => tell());
    } catch {
      tell();
    }
  }

  function serveControl(socket: Socket, frames: FrameSource, role: string, skewed: boolean, sessionId?: string): void {
    frames.onError = () => socket.destroy();
    frames.listen((f: Frame) => {
      // A throw here would end the host. Close this connection instead.
      try {
        if (socket.destroyed) return;
        const j = f.type === 0 ? f.json : undefined;
        if (j === null || typeof j !== 'object' || Array.isArray(j)) throw new Error('a request must be a JSON object');
        const r = j as Record<string, unknown>;
        if (!Number.isSafeInteger(r.id) || (r.id as number) < 1 || !str(r.op)) throw new Error('a request needs an id and an op');
        const res = answer(r as Req, role, skewed, socket, sessionId);
        if (!(res instanceof Promise)) return void socket.write(encodeJson(res));
        // Only `end` answers later.
        void res.then((v) => {
          if (r.op === 'end' && v.ok === true) return answerEnd(socket, v);
          try {
            if (!socket.destroyed) socket.write(encodeJson(v));
          } catch (e) {
            log(`closed a ${role} connection: ${oneLine(e)}`);
            socket.destroy();
          }
        });
      } catch (e) {
        log(`closed a ${role} connection: ${oneLine(e)}`);
        socket.destroy();
      }
    });
  }

  function serveStream(socket: Socket, frames: FrameSource, tid: string): void {
    if (!terminals.get(tid)) {
      log('refused stream: unknown terminal');
      return void socket.destroy();
    }
    if ((viewers.get(tid) ?? 0) >= MAX_VIEWERS) {
      log(`refused stream of ${tid}: too many viewers`);
      return void socket.destroy();
    }
    viewers.set(tid, (viewers.get(tid) ?? 0) + 1);
    let done = false;
    let detach = () => {};
    // Stop listening for good: on close, on a fault and before any close we start. Runs once.
    const finish = () => {
      if (done) return;
      done = true;
      detach();
      const n = (viewers.get(tid) ?? 1) - 1;
      if (n > 0) viewers.set(tid, n);
      else viewers.delete(tid);
    };
    const end = (why: string) => {
      log(`closed stream of ${tid}: ${why}`);
      finish();
      socket.destroy();
    };
    socket.on('close', finish);
    frames.onError = () => finish();

    const send = (buf: Buffer) => {
      for (let i = 0; i < buf.length; i += MAX_FRAME) socket.write(encodeBinary(buf.subarray(i, i + MAX_FRAME)));
    };
    // `attach` calls onExit at once for a terminal that has already ended; hold it until the scrollback is sent.
    let attached = false;
    let exitCode: number | undefined;
    const sendExit = (code: number) => {
      if (done) return;
      socket.write(encodeJson({ t: 'exit', code }));
      finish();
      socket.end();
    };
    const a = terminals.attach(
      tid,
      (chunk) => {
        if (done) return;
        if (socket.writableLength > MAX_UNSENT_BYTES) return end('viewer too slow');
        send(chunk);
      },
      (code) => {
        if (attached) sendExit(code);
        else exitCode = code;
      },
    );
    if (!a) return end('unknown terminal');
    attached = true;
    detach = a.detach;
    log(`stream opened for ${tid}`);
    if (a.scrollback.length === 0) socket.write(encodeBinary(a.scrollback));
    else send(a.scrollback);
    if (exitCode !== undefined) return sendExit(exitCode);

    frames.listen((f: Frame) => {
      if (done) return;
      // A throw here would end the host. Close this connection instead.
      try {
        const j = f.type === 0 ? f.json : undefined;
        if (j === null || typeof j !== 'object' || Array.isArray(j)) return end('unknown frame');
        const m = j as Record<string, unknown>;
        const keys = Object.keys(m).sort().join(',');
        if (m.t === 'input' && keys === 'data,t' && str(m.data)) {
          if (Buffer.byteLength(m.data, 'utf8') > MAX_INPUT_BYTES) return end('input too large');
          terminals.write(tid, m.data);
        } else if (m.t === 'resize' && keys === 'cols,rows,t' && validCols(m.cols) && validRows(m.rows)) {
          terminals.resize(tid, m.cols, m.rows);
        } else end('unknown frame');
      } catch (e) {
        end(`input failed: ${oneLine(e)}`);
      }
    });
  }

  async function connection(socket: Socket): Promise<void> {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    let hs;
    try {
      hs = await serverHandshake(socket, { key: o.key, secretFor, version: o.version, protocol: o.protocol });
    } catch (e) {
      log(`handshake refused: ${oneLine(e)}`);
      return;
    }
    if (hs.role === 'control' || hs.role === 'session') serveControl(socket, hs.frames, hs.role, hs.protocol !== (o.protocol ?? PROTOCOL), hs.sessionId);
    else serveStream(socket, hs.frames, hs.role.slice('stream:'.length));
  }

  const server = createServer((socket) => {
    connection(socket).catch((e) => {
      log(`connection failed: ${oneLine(e)}`);
      socket.destroy();
    });
  });

  return {
    server,
    liveSessions: () => terminals.liveSessions(),
    refuseStarts: () => {
      refusing = true;
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        if (!server.listening) return resolve();
        server.close(() => resolve());
      }),
  };
}
