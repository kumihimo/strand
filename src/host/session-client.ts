// One request to the session host as a session (RFC 0005 section 8), for the message bridge and the hooks. It
// loads only the protocol, so a hook stays fast, and knows nothing of terminals.
import { createConnection } from 'node:net';
import { clientHandshake, encodeJson } from './protocol.ts';

/** Where a session reaches the host and how it proves itself: from its env, set by the host when it started it. */
export type SessionAuth = { pipe: string; token: string; session: string };

/** The session's host and credentials from its env, or undefined when the host did not start this session. */
export function sessionAuth(env: NodeJS.ProcessEnv): SessionAuth | undefined {
  const pipe = env.STRAND_HOST_PIPE;
  const token = env.STRAND_SESSION_TOKEN;
  const session = env.STRAND_SESSION_ID;
  if (!pipe || !token || !session) return undefined;
  return { pipe, token, session };
}

/** A refusal from the host: its reason and code. */
export class SessionRefusal extends Error {
  readonly code: string | undefined;
  constructor(message: string, code: string | undefined) {
    super(message);
    this.code = code;
  }
}

/**
 * Connect, hand-shake with the session's token, send `{id: 1, op, ...body}`, read the answer and close, all within
 * `timeoutMs`. Resolves with the answer's fields; rejects with a SessionRefusal when the host refuses, and with an
 * Error when it cannot be reached or does not answer in time.
 */
export async function sessionCall(auth: SessionAuth, op: string, body: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
  const socket = createConnection(auth.pipe);
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`The session host did not answer within ${timeoutMs / 1000} s.`)), timeoutMs);
  });
  const call = async (): Promise<Record<string, unknown>> => {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('connect', () => {
        socket.off('error', reject);
        resolve();
      });
    });
    const { frames } = await clientHandshake(socket, { token: auth.token, session: auth.session, role: 'session', timeoutMs });
    socket.write(encodeJson({ ...body, id: 1, op }));
    const f = await frames.next();
    const r = f.type === 0 ? (f.json as Record<string, unknown> | null) : null;
    if (!r || typeof r !== 'object' || r.id !== 1) throw new Error('The session host sent something Strand does not understand.');
    if (r.ok !== true) throw new SessionRefusal(typeof r.error === 'string' ? r.error : 'refused', typeof r.code === 'string' ? r.code : undefined);
    const { id: _id, ok: _ok, ...rest } = r;
    return rest;
  };
  // A rejection of the loser must not go unhandled.
  limit.catch(() => {});
  try {
    return await Promise.race([call(), limit]);
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
}
