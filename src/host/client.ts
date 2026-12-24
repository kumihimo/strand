import { createConnection, type Socket } from 'node:net';
import { ensureHost, findHost, killHungHost } from './launch.ts';
import { clientHandshake, encodeJson, FROZEN_OPS, HANDSHAKE_MS, HandshakeTimeoutError, PROTOCOL, validRole, type Frame, type FrameSource, type HostEvent } from './protocol.ts';
import { TerminalBusyError, TerminalLimitError, oneLine, type IdleRequest, type TerminalInfo, type TerminalTarget } from './terminal-api.ts';

/** How long a control request waits for its response by default. */
export const REQUEST_TIMEOUT_MS = 10_000;

/** How a client proves itself: the host key (control and stream), or a session's token and id. */
export type HostAuth = { key: string } | { token: string; session: string };

/** A control response: `ok` with the op's fields, or `error` and maybe `code`. */
export type HostResponse = { id: number; ok: boolean; error?: string; code?: string; [k: string]: unknown };

/** What a stream calls: output (the scrollback first, then live output), the exit code, the close. */
export type StreamHandlers = {
  onData: (chunk: Buffer) => void;
  onExit?: (code: number) => void;
  onClose?: () => void;
};

/** One terminal's stream connection. */
export type HostStream = {
  input(data: string): void;
  resize(cols: number, rows: number): void;
  close(): void;
};

/** A connection to the session host. */
export type HostClient = {
  /** The host's version, from its handshake. */
  version: string;
  /** The host's protocol. When it is not this client's, only the frozen ops (`list`, `end`) may be sent. */
  protocol: number;
  /** Whether the connection has closed; every later request rejects. */
  readonly closed: boolean;
  /**
   * Send `{id, op, ...body}` and resolve with the response of the same id. Rejects once the
   * connection is closed, or when no response comes within the request timeout (or `timeoutMs`, when given).
   */
  request(op: string, body?: Record<string, unknown>, timeoutMs?: number): Promise<HostResponse>;
  /** Open a stream connection to a terminal (the host key only). */
  stream(terminalId: string, handlers: StreamHandlers): Promise<HostStream>;
  /**
   * Ask the host for its events (`ended` when a session exits) and pass each to `onEvent`. `onClose` is called
   * once when this connection closes, for any reason. Resolves with the host's answer: a host without events
   * refuses the op, and nothing more happens. Optional so a test fake may leave it out.
   */
  watch?(onEvent: (e: HostEvent) => void, onClose?: () => void): Promise<HostResponse>;
  close(): void;
};

/** Connect to `pipe` and complete the handshake for `role`. Rejects on a connect or handshake fault. */
async function open(pipe: string, auth: HostAuth, role: string, protocol?: number): Promise<{ socket: Socket; version: string; protocol: number; frames: FrameSource }> {
  const socket = createConnection(pipe);
  await new Promise<void>((resolve, reject) => {
    // A pipe whose host is hung may never complete the connect: that counts against the handshake's limit.
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new HandshakeTimeoutError());
    }, HANDSHAKE_MS);
    const fail = (e: Error) => {
      clearTimeout(timer);
      reject(e);
    };
    socket.once('error', fail);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.off('error', fail);
      resolve();
    });
  });
  const opts = 'key' in auth ? { key: auth.key, role, protocol } : { token: auth.token, session: auth.session, role, protocol };
  const r = await clientHandshake(socket, opts);
  return { socket, version: r.version, protocol: r.protocol, frames: r.frames };
}

/** Options for {@link connectHost}. */
export type ConnectOptions = { requestTimeoutMs?: number; /** A test seam: the protocol to speak (default PROTOCOL). */ protocol?: number };

/** Connect to the host at `pipe` as `role` (`control` or `session`). */
export async function connectHost(pipe: string, auth: HostAuth, role: string, opts: ConnectOptions = {}): Promise<HostClient> {
  const timeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const { socket, version, protocol, frames } = await open(pipe, auth, role, opts.protocol);
  type Pending = { resolve: (r: HostResponse) => void; reject: (e: Error) => void; timer: NodeJS.Timeout };
  const pending = new Map<number, Pending>();
  /** Ids that timed out: a late response to one is dropped, not taken as a fault. */
  const late = new Set<number>();
  let nextId = 1;
  let closed: Error | undefined;
  let onEvent: ((e: HostEvent) => void) | undefined;
  let onClose: (() => void) | undefined;

  const shut = (e: Error) => {
    if (closed) return;
    closed = e;
    socket.destroy();
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    pending.clear();
    try {
      onClose?.();
    } catch {
      // A listener's fault must not escape from a socket event.
    }
  };
  frames.onError = () => shut(new Error('The connection to the session host was closed.'));
  frames.listen((f: Frame) => {
    const r = f.type === 0 ? (f.json as HostResponse | null) : null;
    // An event has a `t` and no id. One this client does not know is skipped, so a newer host may add more.
    if (r && typeof r === 'object' && !('id' in r) && typeof (r as { t?: unknown }).t === 'string') {
      const e = r as unknown as { t: string; terminalId?: unknown };
      if (e.t === 'ended' && typeof e.terminalId === 'string') {
        try {
          onEvent?.({ t: 'ended', terminalId: e.terminalId });
        } catch {
          // As above.
        }
      }
      return;
    }
    if (r && typeof r === 'object' && late.delete(r.id)) return;
    const p = r && typeof r === 'object' ? pending.get(r.id) : undefined;
    if (!p) return shut(new Error('The session host sent something Strand does not understand.'));
    pending.delete(r!.id);
    clearTimeout(p.timer);
    p.resolve(r!);
  });

  const client: HostClient = {
    version,
    protocol,
    get closed() {
      return closed !== undefined;
    },
    request(op, body = {}, limitMs = timeoutMs) {
      if (closed) return Promise.reject(closed);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          late.add(id);
          reject(new Error(`The session host did not answer within ${limitMs / 1000} s.`));
        }, limitMs);
        pending.set(id, { resolve, reject, timer });
        socket.write(encodeJson({ ...body, id, op }));
      });
    },
    async stream(terminalId, h) {
      if (!('key' in auth)) throw new Error('a stream needs the host key');
      const s = await open(pipe, auth, `stream:${terminalId}`, opts.protocol);
      let ended = false;
      const done = () => {
        if (ended) return;
        ended = true;
        s.socket.destroy();
        try {
          h.onClose?.();
        } catch {
          // Closed already: nothing more to do.
        }
      };
      s.frames.onError = done;
      s.frames.listen((f: Frame) => {
        if (ended) return;
        // A throwing handler must not escape from a socket event: it closes this stream instead.
        try {
          if (f.type === 1) return h.onData(f.data);
          const m = f.json as { t?: unknown; code?: unknown } | null;
          if (m && m.t === 'exit' && typeof m.code === 'number') h.onExit?.(m.code);
        } catch {
          done();
        }
      });
      return {
        input: (data) => void (!ended && s.socket.write(encodeJson({ t: 'input', data }))),
        resize: (cols, rows) => void (!ended && s.socket.write(encodeJson({ t: 'resize', cols, rows }))),
        close: done,
      };
    },
    watch(handler, closeHandler) {
      onEvent = handler;
      onClose = closeHandler;
      return client.request('watch');
    },
    close: () => shut(new Error('The connection to the session host was closed.')),
  };
  return client;
}

/**
 * What starting a terminal through the host takes. `title`: the bead's title from the cockpit's snapshot, which the host
 * shows beside the bead id on the session's messages (RFC 0005 section 8), so the host never asks bd for it.
 */
/** A bead's session or a manager chat's, and where it runs. */
export type HostStart = TerminalTarget & { cwd: string; sessionId?: string; cols?: number; rows?: number; title?: string };

/** A terminal attached over a stream connection: what it showed so far, and how to let go. */
export type HostAttachment = { scrollback: Buffer; detach(): void };

/**
 * The session host as the cockpit shows it: none, or its version and whether this app may only read it. A
 * host of another protocol (an older app's, after an update) is read-only, with the message to show beside
 * End host.
 */
/**
 * `preparing`: no host answers yet, and a start is making the per-version copy it will run from. `notAnswering`:
 * the host's pipe takes a connection but the handshake gets no answer within 2 s, or a ping none within its
 * limit; `message` is {@link NOT_ANSWERING}, shown beside End host.
 */
export type HostState =
  | { running: false; preparing?: true }
  | { running: false; preparing?: never; notAnswering: true; message: string }
  | { running: true; version: string; readOnly: boolean; message?: string };

/** What the cockpit shows over a host of another version: its sessions are read-only until it is ended. */
export function skewMessage(version: string): string {
  return `These sessions run on Strand ${version}. End the session host to use this version.`;
}

/** A start refused because the running host is of another version; its message is {@link skewMessage}. */
export class HostSkewError extends Error {
  constructor(version: string) {
    super(skewMessage(version));
    this.name = 'HostSkewError';
  }
}

/**
 * The terminals as the cockpit's routes and work queue use them: every call is async. `HostTerminals`
 * is the real one; tests pass a fake over the in-process manager.
 */
export type CockpitTerminals = {
  list(): Promise<TerminalInfo[]>;
  get(id: string): Promise<TerminalInfo | undefined>;
  liveFor(beadId: string): Promise<TerminalInfo | undefined>;
  start(o: HostStart): Promise<TerminalInfo>;
  kill(id: string): Promise<boolean>;
  typeLine(beadId: string, text: string): Promise<number>;
  /** Type a line into a session's terminal only when Claude waits at an empty prompt: why not, or undefined. With no text it only looks. */
  typeIdle(o: IdleRequest): Promise<string | undefined>;
  write(id: string, data: string): Promise<boolean>;
  resize(id: string, cols: number, rows: number): Promise<boolean>;
  attach(id: string, onData: (chunk: Buffer) => void, onExit: (code: number) => void, onClose?: () => void): Promise<HostAttachment | undefined>;
  /** The running host, if any; never starts one. */
  host(): Promise<HostState>;
  /** Ask the running host to end its sessions and stop; false when no host runs. */
  endHost(): Promise<boolean>;
  /** Kill a host that does not answer, with its tree, after the user confirmed; false when none was killed. */
  killHost(): Promise<boolean>;
  /** Call `listener` soon after a session ends, so the work queue can fill the slot. Optional for fakes. */
  onSessionEnded?(listener: () => void): void;
  close(): void;
};

/**
 * The session host could not be reached or did not answer: it is stopping or starting, a request
 * timed out, or the connection closed. Nothing is known to have started, so a caller may try again later.
 */
export class HostUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostUnavailableError';
  }
}

/** What the cockpit shows over a host that does not answer the handshake (RFC 0005 section 3), beside End host. */
export const NOT_ANSWERING = 'The session host is not answering';

/** The host's pipe takes the connection, but no handshake answer comes within 2 s: the host is hung. */
export class HostNotAnsweringError extends HostUnavailableError {
  constructor() {
    super(NOT_ANSWERING);
    this.name = 'HostNotAnsweringError';
  }
}

/** The error a refused request maps to: the manager's own errors for `busy` and `limit`. */
function refusal(r: HostResponse, chat = false): Error {
  if (r.code === 'busy') return new TerminalBusyError(chat ? 'chat' : 'bead');
  if (r.code === 'limit') return new TerminalLimitError(Number(/\((\d+)\)/.exec(r.error ?? '')?.[1] ?? 0));
  return new Error(r.error ?? 'The session host refused this.');
}

/** How often the cockpit's control connection pings the host (RFC 0005 section 3). */
export const PING_MS = 15_000;

/** How long End host waits for its answer: the host's hard limit (15 s) and a margin. */
export const END_ANSWER_MS = 20_000;

/** How often `start` asks whether a stopping host has gone. */
const GONE_POLL_MS = 100;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Ops that are safe to send again on a new connection when the old one closed under them. */
const RETRY = ['list', 'stop', 'resize'];

/**
 * The session host's terminals, as the cockpit (or any client, RFC 0005 section 14) uses them. Every
 * call is async. Only `start` starts a host (through `ensureHost`); with no host, `list` is empty,
 * `typeLine` 0 and the others false or undefined. A host of another protocol is read-only: `list` works,
 * `start` throws a HostSkewError, and the rest answer as with no host (ADR 0037). One control connection is
 * kept and opened again when it closed.
 */
export class HostTerminals implements CockpitTerminals {
  readonly #ensure: (onPreparing: (preparing: boolean) => void) => Promise<HostClient>;
  readonly #find: () => Promise<HostClient | undefined>;
  readonly #killHung: () => Promise<boolean>;
  readonly #goneWaitMs: number;
  readonly #pingMs: number;
  readonly #pingTimeoutMs: number;
  #pinger: NodeJS.Timeout | undefined;
  /** The last look found a host that took the connection and did not answer. */
  #notAnswering = false;
  #client: HostClient | undefined;
  readonly #ended = new Set<() => void>();
  /** An End host is under way: its closed connection is no wake. */
  #ending = false;
  /** Starts of this cockpit now making the per-version copy. */
  #preparing = 0;
  readonly #onPreparing = (v: boolean): void => {
    this.#preparing += v ? 1 : -1;
  };

  constructor(o: {
    configDir: string;
    root: string;
    env: NodeJS.ProcessEnv;
    /** The Node that runs the host; defaults as `ensureHost` does. */
    node?: string;
    ensure?: (onPreparing: (preparing: boolean) => void) => Promise<HostClient>;
    find?: () => Promise<HostClient | undefined>;
    /** Kill the host that does not answer; `killHungHost` by default. */
    killHung?: () => Promise<boolean>;
    /** How long `start` waits for a stopping host to go (default 10 s). */
    goneWaitMs?: number;
    /** How often the kept control connection pings the host (default 15 s). */
    pingMs?: number;
    /** How long a ping waits for its answer before the host counts as not answering (default 2 s). */
    pingTimeoutMs?: number;
  }) {
    this.#ensure = o.ensure ?? ((onPreparing) => ensureHost({ configDir: o.configDir, root: o.root, env: o.env, node: o.node, onPreparing }));
    this.#find = o.find ?? (() => findHost(o.configDir, o.env));
    this.#killHung = o.killHung ?? (() => killHungHost(o.configDir, o.env));
    this.#goneWaitMs = o.goneWaitMs ?? 10_000;
    this.#pingMs = o.pingMs ?? PING_MS;
    this.#pingTimeoutMs = o.pingTimeoutMs ?? HANDSHAKE_MS;
  }

  #open(): HostClient | undefined {
    return this.#client && !this.#client.closed ? this.#client : undefined;
  }

  /**
   * The open control connection, else one to a running host, else (with `start`) to a newly started host. A host
   * that does not answer is recorded for `host()`: without `start` it counts as none, with `start` it throws.
   */
  async #connect(start: boolean): Promise<HostClient | undefined> {
    const now = this.#open();
    if (now) return now;
    let c: HostClient | undefined;
    try {
      c = start ? await this.#ensure(this.#onPreparing) : await this.#find();
    } catch (e) {
      if (!(e instanceof HostNotAnsweringError)) throw e;
      this.#notAnswering = true;
      if (start) throw e;
      return undefined;
    }
    this.#notAnswering = false;
    if (!c) return undefined;
    // Another call may have connected meanwhile: keep one connection.
    const other = this.#open();
    if (other) {
      c.close();
      return other;
    }
    this.#client = c;
    this.#watch(c);
    this.#ping(c);
    return c;
  }

  /**
   * Ping the kept connection every interval (RFC 0005 section 3), so a host that died is seen within one. A
   * closed connection is seen by the watch already. A ping with no answer in time means a host that hung or died
   * under a connection that stayed open: let go of it and wake the listeners, as for a lost host.
   */
  #ping(c: HostClient): void {
    clearInterval(this.#pinger);
    const timer = setInterval(() => {
      if (this.#client !== c || c.closed) return clearInterval(timer);
      c.request('ping', {}, this.#pingTimeoutMs).catch(() => {
        if (this.#client !== c || c.closed) return;
        clearInterval(timer);
        this.#client = undefined;
        c.close();
        this.#notAnswering = true;
        this.#wake();
      });
    }, this.#pingMs);
    timer.unref?.();
    this.#pinger = timer;
  }

  /**
   * Ask a host of this protocol to say when a session ends. The watch is sent before any later request on the
   * connection, so the host has it first. A host that stops takes its sessions with it, so a connection lost
   * while it is the kept one wakes the listeners too; one closed by `close()` does not.
   */
  #watch(c: HostClient): void {
    if (c.protocol !== PROTOCOL || !c.watch) return;
    c.watch(
      (e) => {
        if (e.t === 'ended') this.#wake();
      },
      () => {
        if (this.#client === c) this.#wake();
      },
    ).catch(() => {
      // An older host refuses it, or the connection closed: the queue's own tick still runs.
    });
  }

  #wake(): void {
    if (this.#ending) return;
    for (const fn of this.#ended) {
      try {
        fn();
      } catch {
        // A listener's fault is its own.
      }
    }
  }

  /** Call `listener` when a session of the host ends, or the host is lost; on every connection made later too. */
  onSessionEnded(listener: () => void): void {
    this.#ended.add(listener);
  }

  /**
   * Send `op`; undefined when there is no host, or when the host is of another protocol and `op` is not one
   * every version keeps. A closed connection is opened again once for a safe op.
   */
  async #call(op: string, body: Record<string, unknown>, start = false, timeoutMs?: number): Promise<HostResponse | undefined> {
    for (let attempt = 0; ; attempt++) {
      const c = await this.#connect(start);
      if (!c) return undefined;
      if (c.protocol !== PROTOCOL && !FROZEN_OPS.includes(op)) return undefined;
      try {
        return await c.request(op, body, timeoutMs);
      } catch (e) {
        if (attempt > 0 || !c.closed || !RETRY.includes(op)) throw e;
      }
    }
  }

  /** Every terminal of the host, live and recently exited; `[]` when no host runs. */
  async list(): Promise<TerminalInfo[]> {
    const r = await this.#call('list', {});
    if (!r) return [];
    if (!r.ok) throw refusal(r);
    return r.terminals as TerminalInfo[];
  }

  async get(id: string): Promise<TerminalInfo | undefined> {
    return (await this.list()).find((t) => t.id === id);
  }

  /** The bead's live terminal, if any. */
  async liveFor(beadId: string): Promise<TerminalInfo | undefined> {
    return (await this.list()).find((t) => t.beadId === beadId && !t.exited);
  }

  /**
   * Start a terminal, starting the host first when none runs. A host that answers `stopping` is waited
   * out and the start sent once to a new host. Throws `TerminalBusyError`, `TerminalLimitError`,
   * `HostUnavailableError` or the host's reason.
   */
  async start(o: HostStart): Promise<TerminalInfo> {
    let r = await this.#startOnce(o);
    if (!r.ok && r.code === 'stopping') {
      await this.#stoppingGone();
      r = await this.#startOnce(o);
    }
    if (!r.ok && r.code === 'stopping') throw new HostUnavailableError(r.error ?? 'The session host is stopping. Try again in a moment.');
    if (!r.ok) throw refusal(r, o.chat !== undefined);
    return r.terminal as TerminalInfo;
  }

  /**
   * Send `start` once (never again on a new connection: it may have started). A transport fault is a
   * HostUnavailableError; a host of another protocol, a HostSkewError.
   */
  async #startOnce(o: HostStart): Promise<HostResponse> {
    let c: HostClient | undefined;
    try {
      c = await this.#connect(true);
    } catch (e) {
      if (e instanceof HostUnavailableError) throw e;
      throw new HostUnavailableError(oneLine(e));
    }
    if (c && c.protocol !== PROTOCOL) throw new HostSkewError(c.version);
    let r: HostResponse;
    try {
      r = (await this.#call('start', { ...o }, true))!;
    } catch (e) {
      throw new HostUnavailableError(oneLine(e));
    }
    // A host from before manager chats speaks this protocol but does not know the field.
    if (!r.ok && o.chat !== undefined && r.error === 'unknown field') throw new HostSkewError(c?.version ?? 'an older version');
    return r;
  }

  async host(): Promise<HostState> {
    let c: HostClient | undefined;
    try {
      c = await this.#connect(false);
    } catch {
      c = undefined;
    }
    if (!c && this.#notAnswering) return { running: false, notAnswering: true, message: NOT_ANSWERING };
    if (!c) return this.#preparing > 0 ? { running: false, preparing: true } : { running: false };
    if (c.protocol === PROTOCOL) return { running: true, version: c.version, readOnly: false };
    return { running: true, version: c.version, readOnly: true, message: skewMessage(c.version) };
  }

  /**
   * Send `end`, which every version keeps, and let go of the connection the stop closes. The host answers once its
   * sessions are ended, so this waits up to END_ANSWER_MS. A connection that closes first is a host that exited at
   * its hard limit: ended, unless a host still answers.
   */
  async endHost(): Promise<boolean> {
    // The sessions it ends and the connection it closes are no reason to wake the queue: it would start a new host.
    this.#ending = true;
    try {
      let r: HostResponse | undefined;
      try {
        r = await this.#call('end', {}, false, END_ANSWER_MS);
      } catch (e) {
        this.close();
        const still = await this.#find().catch(() => undefined);
        if (!still) return true;
        still.close();
        throw e;
      }
      if (!r) return false;
      if (!r.ok) throw refusal(r);
      this.close();
      return true;
    } finally {
      this.#ending = false;
    }
  }

  /**
   * Kill a host that does not answer, with its tree (`killHungHost`), once the user has confirmed. Only when the
   * host does not answer now: one that answers is ended with `endHost`.
   */
  async killHost(): Promise<boolean> {
    const state = await this.host();
    if (state.running || !('notAnswering' in state)) return false;
    this.close();
    const killed = await this.#killHung();
    if (killed) this.#notAnswering = false;
    return killed;
  }

  /** Let go of a stopping host and wait until it no longer answers; a HostUnavailableError when it still does after the wait. */
  async #stoppingGone(): Promise<void> {
    this.close();
    const end = Date.now() + this.#goneWaitMs;
    for (;;) {
      const c = await this.#find();
      if (!c) return;
      c.close();
      if (Date.now() >= end) throw new HostUnavailableError(`The session host did not stop within ${this.#goneWaitMs / 1000} s. Try again.`);
      await sleep(GONE_POLL_MS);
    }
  }

  /** Ask a live terminal to stop; false for an unknown one or with no host. */
  async kill(id: string): Promise<boolean> {
    const r = await this.#call('stop', { terminalId: id });
    if (!r || r.code === 'unknown') return false;
    if (!r.ok) throw refusal(r);
    return r.stopping === true;
  }

  /** Type a line into every live terminal of the bead; how many took it (0 with no host). */
  async typeLine(beadId: string, text: string): Promise<number> {
    const r = await this.#call('typeLine', { beadId, text });
    if (!r) return 0;
    if (!r.ok) throw refusal(r);
    return r.count as number;
  }

  /** Type a line only into an idle session, or say why not: also with no host, or one from before this op. */
  async typeIdle(o: IdleRequest): Promise<string | undefined> {
    const r = await this.#call('typeIdle', o);
    if (!r) return 'no session host';
    if (!r.ok && r.error === 'unknown op') return 'an older session host';
    if (!r.ok) throw refusal(r);
    return r.typed === true ? undefined : String(r.why);
  }

  /** Write to a live terminal; false for an unknown one or with no host. */
  async write(id: string, data: string): Promise<boolean> {
    const r = await this.#call('write', { terminalId: id, data });
    if (!r || r.code === 'unknown') return false;
    if (!r.ok) throw refusal(r);
    return true;
  }

  /** Resize a live terminal; false for an unknown one or with no host. */
  async resize(id: string, cols: number, rows: number): Promise<boolean> {
    const r = await this.#call('resize', { terminalId: id, cols, rows });
    if (!r || r.code === 'unknown') return false;
    if (!r.ok) throw refusal(r);
    return true;
  }

  /**
   * Attach to a terminal over its own stream connection: resolves with the scrollback, then calls
   * `onData` for live output and `onExit` once. Undefined for an unknown terminal or with no host.
   * Output and exit are held until the caller has the scrollback, as with the in-process manager.
   * `onClose` is called once, after any output and exit, when the stream closes without a detach:
   * the host ended it (a slow viewer, a crash, a closed pipe).
   */
  async attach(
    id: string,
    onData: (chunk: Buffer) => void,
    onExit: (code: number) => void,
    onClose?: () => void,
  ): Promise<HostAttachment | undefined> {
    if (!validRole(`stream:${id}`)) return undefined;
    const c = await this.#connect(false);
    if (!c || c.protocol !== PROTOCOL) return undefined;
    let stream: HostStream | undefined;
    let detached = false;
    const detach = () => {
      detached = true;
      stream?.close();
    };
    let state: 'waiting' | 'held' | 'live' = 'waiting';
    const held: (() => void)[] = [];
    const deliver = (fn: () => void) => {
      if (state === 'live') fn();
      else held.push(fn);
    };
    return new Promise<HostAttachment | undefined>((resolve, reject) => {
      const handlers: StreamHandlers = {
        onData: (chunk) => {
          if (state !== 'waiting') return deliver(() => onData(chunk));
          // The host sends the scrollback first. A long one spans frames: the rest of it follows as output, in order.
          state = 'held';
          resolve({ scrollback: chunk, detach });
          setImmediate(() => {
            state = 'live';
            for (const fn of held.splice(0)) {
              if (detached) return;
              try {
                fn();
              } catch {
                detach();
              }
            }
          });
        },
        onExit: (code) => deliver(() => onExit(code)),
        onClose: () => {
          if (state === 'waiting') return resolve(undefined);
          if (!detached && onClose) deliver(onClose);
        },
      };
      c.stream(id, handlers).then(
        (s) => {
          stream = s;
          if (detached) s.close();
        },
        reject,
      );
    });
  }

  /** Close the control connection; a later call opens a new one. */
  close(): void {
    // Let go first, so the closing connection does not wake the listeners.
    const c = this.#client;
    this.#client = undefined;
    clearInterval(this.#pinger);
    this.#pinger = undefined;
    c?.close();
  }
}
