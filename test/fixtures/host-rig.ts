// A real host server on a temp socket (a pipe on Windows) over the real Terminals and a fake pty, for the
// message tests: start sessions as the cockpit does, then speak for them with their own env.
import type { TestContext } from 'node:test';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Terminals, type PtyProcess, type SpawnPty } from '../../src/host/terminals.ts';
import { createHostServer } from '../../src/host/server.ts';
import { connectHost, type HostClient } from '../../src/host/client.ts';
import type { ChatTarget } from '../../src/core/chats.ts';
import { tmpDir } from './tmp.ts';

export const RIG_KEY = 'a'.repeat(64);

/** A pty that records what is written to it and can be made to exit. */
export class RecordingPty implements PtyProcess {
  pid = 1;
  written: string[] = [];
  #exit: ((e: { exitCode: number }) => void)[] = [];
  #data: ((d: string) => void)[] = [];
  write(d: string) {
    this.written.push(d);
  }
  resize() {}
  kill() {}
  onData(cb: (d: string) => void) {
    this.#data.push(cb);
  }
  /** The program in it writes. */
  show(d: string) {
    for (const cb of this.#data) cb(d);
  }
  onExit(cb: (e: { exitCode: number }) => void) {
    this.#exit.push(cb);
  }
  exit(code: number) {
    for (const cb of [...this.#exit]) cb({ exitCode: code });
  }
}

export type RigSession = { beadId: string; sessionId: string; env: NodeJS.ProcessEnv; pty: RecordingPty };

export async function hostRig(t: TestContext) {
  const ptys: RecordingPty[] = [];
  const envs: NodeJS.ProcessEnv[] = [];
  const logs: string[] = [];
  const spawn: SpawnPty = (_file, _args, opts) => {
    const pty = new RecordingPty();
    ptys.push(pty);
    envs.push(opts.env);
    return pty;
  };
  const terminals = new Terminals({ spawn, nodePath: 'NODE', cliPath: 'CLI', maxSessions: 8, env: { PATH: '/bin' } });
  const dir = tmpDir('strand-host-');
  const cwd = tmpDir('strand-repo-');
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\strand-test-${randomBytes(8).toString('hex')}` : join(dir, 'h.sock');
  const host = createHostServer({ terminals, key: RIG_KEY, hostId: 'b'.repeat(32), pipe, log: (l) => logs.push(l) });
  await new Promise<void>((resolve) => host.server.listen(pipe, resolve));
  t.after(() => host.close());
  const control = await connectHost(pipe, { key: RIG_KEY }, 'control');
  t.after(() => control.close());

  /** Start a session as the cockpit does, with the bead's title. */
  const start = async (beadId: string, title?: string): Promise<RigSession> => {
    const r = await control.request('start', { beadId, mode: 'work', cwd, ...(title === undefined ? {} : { title }) });
    if (!r.ok) throw new Error(`start refused: ${r.error}`);
    return { beadId, sessionId: r.sessionId as string, env: envs[envs.length - 1]!, pty: ptys[ptys.length - 1]! };
  };
  /** Start a manager chat as the cockpit does. */
  const startChat = async (chat: ChatTarget, title?: string): Promise<RigSession> => {
    const r = await control.request('start', { chat, mode: 'start', cwd, ...(title === undefined ? {} : { title }) });
    if (!r.ok) throw new Error(`start refused: ${r.error}`);
    return { beadId: chat.scope, sessionId: r.sessionId as string, env: envs[envs.length - 1]!, pty: ptys[ptys.length - 1]! };
  };
  /** A session-role connection with the session's own token. */
  const as = async (s: RigSession): Promise<HostClient> => {
    const c = await connectHost(pipe, { token: s.env.STRAND_SESSION_TOKEN!, session: s.sessionId }, 'session');
    t.after(() => c.close());
    return c;
  };
  return { pipe, cwd, control, start, startChat, as, logs, ptys };
}
