import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Socket } from 'node:net';
import { SESSION_ID } from '../core/naming.ts';

/**
 * The wire protocol version. A stream or session connection is refused unless both sides share it. A control
 * connection completes across versions, and then only the frozen ops below may be used (ADR 0037).
 */
export const PROTOCOL = 1;

/**
 * The ops every version of the host keeps for a control client of any protocol, with their shapes frozen:
 * `list` answers `{terminals}`, and `end` stops the host. A newer app shows an older host's sessions read-only
 * and offers End host through them.
 */
export const FROZEN_OPS: readonly string[] = ['list', 'end'];

/**
 * A frame the host sends on its own, with no request id, to a control client that asked for them with
 * `watch`. A client that never watches is sent none, so an older client never sees one. `ended`: a session's
 * process has exited.
 */
export type HostEvent = { t: 'ended'; terminalId: string };

/** The largest frame body in bytes. A declared length over it closes the connection. */
export const MAX_FRAME = 256 * 1024;

/** The limit on a whole handshake, on each side. */
export const HANDSHAKE_MS = 2000;

/** A frame read from the wire: JSON (type 0) or binary (type 1). */
export type Frame = { type: 0; json: unknown } | { type: 1; data: Buffer };

/** A protocol fault: bad framing, a bad handshake step or a failed proof. */
export class ProtocolError extends Error {}

/** No answer within the handshake limit: the other side took the connection and said nothing (a hung host). */
export class HandshakeTimeoutError extends ProtocolError {
  constructor() {
    super('handshake timed out');
  }
}

/** Frame a JSON value: 4-byte big-endian body length, type byte 0, the UTF-8 body. */
export function encodeJson(obj: unknown): Buffer {
  return encode(0, Buffer.from(JSON.stringify(obj), 'utf8'));
}

/** Frame binary data: 4-byte big-endian body length, type byte 1, the bytes. */
export function encodeBinary(buf: Buffer): Buffer {
  return encode(1, buf);
}

function encode(type: number, body: Buffer): Buffer {
  if (body.length > MAX_FRAME) throw new ProtocolError('frame too large');
  const head = Buffer.alloc(5);
  head.writeUInt32BE(body.length, 0);
  head[4] = type;
  return Buffer.concat([head, body]);
}

/** Splits a byte stream into frames. `push` throws a ProtocolError on a fault; the caller closes. */
export class FrameReader {
  private buf: Buffer = Buffer.alloc(0);

  /** Add a chunk and return every complete frame now available. */
  push(chunk: Buffer): Frame[] {
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    const out: Frame[] = [];
    while (this.buf.length >= 5) {
      const len = this.buf.readUInt32BE(0);
      const type = this.buf[4];
      if (len > MAX_FRAME) throw new ProtocolError('frame too large');
      if (type !== 0 && type !== 1) throw new ProtocolError('bad frame type');
      if (this.buf.length < 5 + len) break;
      const body = this.buf.subarray(5, 5 + len);
      this.buf = this.buf.subarray(5 + len);
      if (type === 1) out.push({ type: 1, data: Buffer.from(body) });
      else {
        try {
          out.push({ type: 0, json: JSON.parse(body.toString('utf8')) });
        } catch {
          throw new ProtocolError('bad JSON frame');
        }
      }
    }
    return out;
  }
}

/**
 * The frames of one socket, read one at a time or as a stream. The handshake returns it so the
 * frames after `ok` (and any bytes already buffered) are not lost. `listen` first delivers what
 * is queued, then each new frame; `onError` gets a framing fault, after which the socket is destroyed.
 */
export class FrameSource {
  private reader = new FrameReader();
  private queue: Frame[] = [];
  private waiter: { resolve: (f: Frame) => void; reject: (e: Error) => void } | undefined;
  private handler: ((f: Frame) => void) | undefined;
  private failure: Error | undefined;
  private ended = false;
  /** Called with a framing fault when `listen` is in use. */
  onError: ((e: Error) => void) | undefined;

  private socket: Socket;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('close', () => this.fail(new ProtocolError('connection closed')));
    socket.on('error', (e) => this.fail(e));
  }

  private onData(chunk: Buffer): void {
    if (this.failure) return;
    let frames: Frame[];
    try {
      frames = this.reader.push(chunk);
    } catch (e) {
      this.socket.destroy();
      this.fail(e as Error);
      return;
    }
    for (const f of frames) this.deliver(f);
  }

  private deliver(f: Frame): void {
    if (this.handler) this.handler(f);
    else if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w.resolve(f);
    } else this.queue.push(f);
  }

  private fail(e: Error): void {
    if (this.failure) return;
    this.failure = e;
    this.ended = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w.reject(e);
    } else if (this.handler) this.onError?.(e);
  }

  /** The next frame; rejects when the connection closes or a framing fault happens. */
  next(): Promise<Frame> {
    const f = this.queue.shift();
    if (f) return Promise.resolve(f);
    if (this.ended) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  /** Deliver the queued frames, then every later one, to `handler`. */
  listen(handler: (f: Frame) => void): void {
    this.handler = handler;
    for (const f of this.queue.splice(0)) handler(f);
    if (this.failure) this.onError?.(this.failure);
  }
}

const NONCE = /^[0-9a-f]{32}$/;
const HEX64 = /^[0-9a-f]{64}$/;

function newNonce(): string {
  return randomBytes(16).toString('hex');
}

/** Lower-case hex HMAC-SHA256 of `message`, keyed by the secret string's UTF-8 bytes. */
function proof(secret: string, message: string): string {
  return createHmac('sha256', secret).update(message, 'utf8').digest('hex');
}

function proofOk(secret: string, message: string, given: unknown): boolean {
  if (typeof given !== 'string' || !HEX64.test(given)) return false;
  return timingSafeEqual(Buffer.from(proof(secret, message), 'hex'), Buffer.from(given, 'hex'));
}

function exactKeys(o: Record<string, unknown>, keys: string[]): boolean {
  const have = Object.keys(o);
  return have.length === keys.length && keys.every((k) => k in o);
}

function asObject(f: Frame, t: string): Record<string, unknown> {
  if (f.type !== 0 || f.json === null || typeof f.json !== 'object' || Array.isArray(f.json)) throw new ProtocolError(`expected ${t}`);
  const o = f.json as Record<string, unknown>;
  if (o.t !== t) throw new ProtocolError(`expected ${t}`);
  return o;
}

/** Whether `role` is `control`, `session` or `stream:<terminal uuid>`. */
export function validRole(role: unknown): role is string {
  if (typeof role !== 'string') return false;
  if (role === 'control' || role === 'session') return true;
  return role.startsWith('stream:') && SESSION_ID.test(role.slice(7));
}

/** Run `body` under one time limit; on a fault or the limit, destroy the socket. */
async function guarded<T>(socket: Socket, timeoutMs: number, body: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new HandshakeTimeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([body(), limit]);
  } catch (e) {
    socket.destroy();
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** Options for {@link serverHandshake}. */
export type ServerHandshakeOptions = {
  /** The key for `control` and `stream:*` roles. */
  key: string;
  /**
   * The secret for a role. For `control` and `stream:*` it is the key. For `session` the host does
   * not yet know which session is calling, so the client hello carries `session` (a session id,
   * the only extra field allowed, only for that role) and this returns that session's token, or
   * undefined to close.
   */
  secretFor?: (role: string, sessionId?: string) => string | undefined;
  /** Whole-handshake limit in ms (default 2000). */
  timeoutMs?: number;
  /** The host's own version, sent in its hello. */
  version?: string;
  /** The protocol this side speaks (default PROTOCOL); a test seam for version skew. */
  protocol?: number;
};

/**
 * The host side. Reads the client hello, answers with its own nonce and proof, checks the client
 * proof and only then sends `ok`. The secret never crosses the wire. On any fault the socket is
 * destroyed and the promise rejects. Returns the role, the session id (role `session`) and the
 * frame source for the rest of the connection.
 */
export function serverHandshake(
  socket: Socket,
  opts: ServerHandshakeOptions,
): Promise<{ role: string; sessionId?: string; protocol: number; frames: FrameSource }> {
  const frames = new FrameSource(socket);
  const own = opts.protocol ?? PROTOCOL;
  return guarded(socket, opts.timeoutMs ?? HANDSHAKE_MS, async () => {
    const hello = asObject(await frames.next(), 'hello');
    const isSession = hello.role === 'session';
    if (!exactKeys(hello, isSession ? ['t', 'protocol', 'role', 'nonce', 'session'] : ['t', 'protocol', 'role', 'nonce'])) {
      throw new ProtocolError('bad hello');
    }
    if (!Number.isInteger(hello.protocol) || !validRole(hello.role)) throw new ProtocolError('bad hello');
    if (typeof hello.nonce !== 'string' || !NONCE.test(hello.nonce)) throw new ProtocolError('bad hello');
    const role = hello.role as string;
    let sessionId: string | undefined;
    if (isSession) {
      if (typeof hello.session !== 'string' || !SESSION_ID.test(hello.session)) throw new ProtocolError('bad hello');
      sessionId = hello.session;
    }
    const secret = opts.secretFor ? opts.secretFor(role, sessionId) : role === 'session' ? undefined : opts.key;
    if (secret === undefined) throw new ProtocolError('unknown role or session');
    const nonce = newNonce();
    socket.write(encodeJson({ t: 'hello', protocol: own, version: opts.version ?? '', nonce, proof: proof(secret, 'host' + hello.nonce) }));
    if (hello.protocol !== own && role !== 'control') {
      // The client reads our hello, sees the mismatch and reports it. We close after it is flushed.
      await new Promise<void>((resolve) => socket.end(resolve));
      throw new ProtocolError(`protocol mismatch: client ${String(hello.protocol)}, host ${own}`);
    }
    const auth = asObject(await frames.next(), 'auth');
    if (!exactKeys(auth, ['t', 'proof']) || !proofOk(secret, 'client' + nonce, auth.proof)) throw new ProtocolError('bad proof');
    socket.write(encodeJson({ t: 'ok' }));
    const protocol = hello.protocol as number;
    return sessionId === undefined ? { role, protocol, frames } : { role, sessionId, protocol, frames };
  });
}

/** Options for {@link clientHandshake}: give `key` for control and stream, `token` and `session` for a session. */
export type ClientHandshakeOptions = {
  key?: string;
  token?: string;
  /** The session id; required with role `session`. */
  session?: string;
  role: string;
  /** Whole-handshake limit in ms (default 2000). */
  timeoutMs?: number;
  /** The protocol this side speaks (default PROTOCOL); a test seam for version skew. */
  protocol?: number;
};

/**
 * The client side. Sends hello, checks the host proof, and only then sends `auth`, so a process
 * squatting on the name learns no proof. Rejects (and destroys the socket) on any fault, including
 * a protocol mismatch on any role but `control`, which names both numbers. Returns the host's version and protocol and the
 * frame source for the rest of the connection.
 */
export function clientHandshake(
  socket: Socket,
  opts: ClientHandshakeOptions,
): Promise<{ version: string; protocol: number; frames: FrameSource }> {
  const frames = new FrameSource(socket);
  return guarded(socket, opts.timeoutMs ?? HANDSHAKE_MS, async () => {
    const secret = opts.token ?? opts.key;
    if (secret === undefined || !validRole(opts.role)) throw new ProtocolError('bad handshake options');
    const nonce = newNonce();
    const own = opts.protocol ?? PROTOCOL;
    const hello: Record<string, unknown> = { t: 'hello', protocol: own, role: opts.role, nonce };
    if (opts.role === 'session') {
      if (opts.session === undefined || !SESSION_ID.test(opts.session)) throw new ProtocolError('bad handshake options');
      hello.session = opts.session;
    }
    socket.write(encodeJson(hello));
    const h = asObject(await frames.next(), 'hello');
    if (!exactKeys(h, ['t', 'protocol', 'version', 'nonce', 'proof'])) throw new ProtocolError('bad host hello');
    if (typeof h.version !== 'string' || typeof h.nonce !== 'string' || !NONCE.test(h.nonce)) throw new ProtocolError('bad host hello');
    if (!proofOk(secret, 'host' + nonce, h.proof)) throw new ProtocolError('host proof failed');
    // Only a host that proved the key may report version skew; otherwise it is a squatter.
    if (!Number.isInteger(h.protocol)) throw new ProtocolError('bad host hello');
    if (h.protocol !== own && opts.role !== 'control') throw new ProtocolError(`protocol mismatch: client ${own}, host ${String(h.protocol)}`);
    socket.write(encodeJson({ t: 'auth', proof: proof(secret, 'client' + h.nonce) }));
    const ok = asObject(await frames.next(), 'ok');
    if (!exactKeys(ok, ['t'])) throw new ProtocolError('bad ok');
    return { version: h.version, protocol: h.protocol as number, frames };
  });
}
