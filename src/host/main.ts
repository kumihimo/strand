// The session host process (RFC 0005): one per config dir. It owns the node-pty terminals, serves
// them over a user-only Unix socket or named pipe, and exits when it has had no live session for
// the idle time. Its entry is src/host/run.ts.
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { userInfo } from 'node:os';
import path from 'node:path';
import { Beads } from '../core/bd.ts';
import { loadConfig, type Config } from '../core/config.ts';
import { strandVersion } from '../core/version.ts';
import { connectHost } from './client.ts';
import { readHostFile, removeHostFile, writeHostFile } from './hostfile.ts';
import { pidAlive, recordHost, releaseHost, sweepDeadHosts, type JournalEntry } from './journal.ts';
import { createLog } from './log.ts';
import { ensurePrivateDir, hostDir, hostFile, journalFile, logFile, pipePath, runDir } from './paths.ts';
import { createRecords } from './records.ts';
import { killTree } from './kill.ts';
import { createHostServer, type HostServer } from './server.ts';
import { loadNodePty, oneLine, Terminals } from './terminals.ts';

/** How long the host waits with no live session before it exits. */
export const DEFAULT_IDLE_MS = 10_000;
/** How long End host waits for the sessions it asked to stop before it kills what is left (RFC 0005 section 6). */
export const DEFAULT_END_GRACE_MS = 10_000;
/** The host exits this long after `end` whatever is left, so End host cannot hang. */
export const DEFAULT_END_LIMIT_MS = 15_000;
/** How often End host looks whether the sessions have exited. */
const END_POLL_MS = 50;
/** On Windows, how long End host waits for a closed terminal's processes after the grace, before it kills their tree. */
const WIN_CLOSE_MS = 1000;
/** How long a stop waits for terminals to exit and their transcripts to be archived. */
const SETTLE_MS = 1500;
/** How long the probe of a socket already in use waits for a host to answer. */
const PROBE_MS = 2000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const USAGE =
  'usage: node src/host/run.ts --config-dir <absolute dir> --root <absolute dir> [--idle-ms <ms>] [--grace-ms <ms>] [--end-limit-ms <ms>]';

/** The host's arguments. `graceMs` and `endLimitMs` are End host's wait and hard limit. */
export type HostArgs = { configDir: string; root: string; idleMs: number; graceMs: number; endLimitMs: number };

/** What `end` answers: how many sessions it ended, and how many of them it had to kill. */
export type EndResult = { ended: number; killed: number };

/** Parse the arguments, or return why they are bad. */
export function parseArgs(argv: string[]): HostArgs | { error: string } {
  const named = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i]!;
    const v = argv[i + 1];
    if (!['--config-dir', '--root', '--idle-ms', '--grace-ms', '--end-limit-ms'].includes(k) || v === undefined || named.has(k)) {
      return { error: `bad argument ${k}` };
    }
    named.set(k, v);
  }
  const configDir = named.get('--config-dir');
  const root = named.get('--root');
  if (!configDir || !path.isAbsolute(configDir)) return { error: '--config-dir must be an absolute folder' };
  if (!root || !path.isAbsolute(root)) return { error: '--root must be an absolute folder' };
  const ms = (k: string, fallback: number) => {
    const v = named.get(k);
    return v === undefined ? fallback : /^\d+$/.test(v) ? Number(v) : NaN;
  };
  const idleMs = ms('--idle-ms', DEFAULT_IDLE_MS);
  const graceMs = ms('--grace-ms', DEFAULT_END_GRACE_MS);
  const endLimitMs = ms('--end-limit-ms', DEFAULT_END_LIMIT_MS);
  for (const [k, n] of [['--idle-ms', idleMs], ['--grace-ms', graceMs], ['--end-limit-ms', endLimitMs]] as const) {
    if (!Number.isSafeInteger(n)) return { error: `${k} must be a whole number of milliseconds` };
  }
  return { configDir: path.resolve(configDir), root: path.resolve(root), idleMs, graceMs, endLimitMs };
}

/** Listen on `pipe`; rejects with the listen error. */
function listen(server: Server, pipe: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => {
      server.off('listening', onListening);
      reject(e);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(pipe);
  });
}

/** Whether anything accepts a connection on `pipe`: `dead` only for ECONNREFUSED or ENOENT. */
function probe(pipe: string): Promise<'alive' | 'dead' | 'unknown'> {
  return new Promise((resolve) => {
    const s = createConnection(pipe);
    const timer = setTimeout(() => {
      s.destroy();
      resolve('unknown');
    }, PROBE_MS);
    s.once('connect', () => {
      clearTimeout(timer);
      s.destroy();
      resolve('alive');
    });
    s.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve(e.code === 'ECONNREFUSED' || e.code === 'ENOENT' ? 'dead' : 'unknown');
    });
  });
}

/** Whether a host answers on `pipe` with the key in `host.json`: a handshake and a ping within PROBE_MS. */
async function answers(pipe: string, key: string | undefined): Promise<boolean> {
  if (!key) return false;
  let timer: NodeJS.Timeout | undefined;
  const attempt = connectHost(pipe, { key }, 'control').then(async (c) => {
    try {
      return (await c.request('ping')).ok === true;
    } finally {
      c.close();
    }
  });
  attempt.catch(() => {});
  const limit = new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), PROBE_MS)));
  try {
    return await Promise.race([attempt, limit]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Take the pipe. On EADDRINUSE: a host that answers means this one is not needed (`running`). On
 * POSIX a socket that refuses connections is stale: it is removed once and the listen tried again.
 * Anything else, a second EADDRINUSE, or EADDRINUSE on win32 with no host answering, is `failed`.
 */
async function own(server: Server, pipe: string, dir: string, log: (m: string) => void): Promise<'owned' | 'running' | 'failed'> {
  const file = hostFile(dir);
  for (let attempt = 0; ; attempt++) {
    try {
      await listen(server, pipe);
      return 'owned';
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') {
        log(`listen on ${pipe} failed: ${oneLine(e)}`);
        return 'failed';
      }
    }
    const before = readHostFile(file)?.key;
    if (await answers(pipe, before)) return 'running';
    // A host that was starting may have written its file meanwhile.
    const after = readHostFile(file)?.key;
    if (after !== before && (await answers(pipe, after))) return 'running';
    if (process.platform === 'win32') {
      log(`the pipe ${pipe} is in use and no host answers on it`);
      return 'failed';
    }
    if (attempt > 0) {
      log(`the socket ${pipe} is still in use after removing it`);
      return 'failed';
    }
    const state = await probe(pipe);
    if (state !== 'dead') {
      log(`another process holds the socket ${pipe} and does not answer as a host`);
      return 'failed';
    }
    log(`removing the stale socket ${pipe}`);
    rmSync(pipe, { force: true });
  }
}

/** Run the host. Resolves only when it fails to start; a running host ends with `process.exit`. */
export async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);
  if ('error' in args) {
    process.stderr.write(`${args.error}\n${USAGE}\n`);
    process.exit(2);
  }
  const { configDir, root, idleMs, graceMs, endLimitMs } = args;
  const platform = process.platform;
  // The host and its sessions read the same config. A dev cockpit's host (STRAND_DEV=1) keeps its own files.
  process.env.STRAND_CONFIG_DIR = configDir;
  const dir = hostDir(configDir, process.env, platform);

  let config: Config;
  let pipe: string;
  try {
    config = loadConfig({ env: process.env });
    pipe = pipePath({ platform, env: process.env, configDir: dir, user: userInfo().username });
    ensurePrivateDir(runDir(dir));
    if (platform !== 'win32') ensurePrivateDir(path.dirname(pipe));
  } catch (e) {
    process.stderr.write(`strand host: ${oneLine(e)}\n`);
    process.exit(1);
  }
  const log = createLog(logFile(dir));
  const jf = journalFile(dir);
  const hf = hostFile(dir);

  const hostId = randomBytes(16).toString('hex');
  const key = randomBytes(32).toString('hex');
  const version = strandVersion();

  // Connections are held, paused, until the sweep is done and host.json names this host.
  const sockets = new Set<Socket>();
  const held: Socket[] = [];
  let host: HostServer | undefined;
  const gate = createServer({ pauseOnConnect: true }, (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    if (host) serve(socket);
    else held.push(socket);
  });
  const serve = (socket: Socket) => {
    host!.server.emit('connection', socket);
    socket.resume();
  };

  let owned = false;
  let terminals: Terminals | undefined;
  let settle: ((ms: number) => Promise<void>) | undefined;
  let idle: NodeJS.Timeout | undefined;
  let stopping: Promise<void> | undefined;
  let journalEntries: () => JournalEntry[] = () => [];

  const stop = (code: number, why: string): Promise<void> => {
    stopping ??= (async () => {
      log(`stopping: ${why}`);
      clearTimeout(idle);
      // No start from here on: killAll below must see every session there will be.
      host?.refuseStarts();
      const before = host ? journalEntries() : [];
      const step = async (what: string, fn: () => unknown) => {
        try {
          await fn();
        } catch (e) {
          log(`${what} failed: ${oneLine(e)}`);
        }
      };
      // killAll records each end and asks each process to stop; settle waits a bounded moment for the exits.
      if (terminals) await step('ending the sessions', () => terminals!.killAll());
      if (settle) await step('waiting for the sessions', () => settle!(SETTLE_MS));
      if (host) await step('closing the server', () => host!.close());
      for (const s of sockets) s.destroy();
      await step('closing the listener', () => new Promise<void>((resolve) => (gate.listening ? gate.close(() => resolve()) : resolve())));
      // A session still alive after the settle stays in the journal without this host's record, so the next host's
      // sweep can end it; other hosts' entries stay. Before `host` is set (a signal during the start sweep) this host
      // has no sessions and the journal is left as it is.
      if (owned && host) await step('writing the journal', () => releaseHost(jf, hostId, before.filter((e) => pidAlive(e.pid)), log));
      // Closing the listener removed its socket file; removing the path again could delete a newer host's socket.
      if (owned) removeHostFile(hf, process.pid);
      log('exit');
      process.exit(code);
    })();
    return stopping;
  };

  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(sig, () => void stop(0, sig));
  process.on('uncaughtException', (e) => {
    log(`uncaught exception: ${oneLine(e)}`);
    void stop(1, 'uncaught exception');
  });
  process.on('unhandledRejection', (e) => {
    log(`unhandled rejection: ${oneLine(e)}`);
    void stop(1, 'unhandled rejection');
  });

  const pty = await loadNodePty();
  if ('error' in pty) {
    log(`node-pty could not load: ${pty.error}`);
    return stop(1, 'no node-pty');
  }

  const taken = await own(gate, pipe, dir, log);
  if (taken === 'running') {
    log('a host is already running for this config; this one exits');
    return stop(0, 'already running');
  }
  if (taken === 'failed') return stop(1, 'could not listen');
  owned = true;

  // This process owns the pipe: settle what a dead host left before anyone is served. A host started with
  // another environment can listen on another path; the sweep keeps the sessions of every host still alive.
  await sweepDeadHosts({ dir, keepHostIds: [hostId], log, env: process.env, platform });

  const beads = new Beads(config.trackerDir);
  const records = createRecords({
    trackerDir: config.trackerDir,
    artefactsVcs: config.artefactsVcs,
    env: process.env,
    comment: (id, text) => beads.comment(id, text),
    warn: log,
  });
  settle = records.settle;
  terminals = new Terminals({
    spawn: pty.spawn,
    nodePath: process.execPath,
    cliPath: path.join(root, 'src', 'cli', 'strand.ts'),
    maxSessions: config.cockpit.maxSessions,
    env: process.env,
    onEnded: (t) => {
      log(`ended session ${t.sessionId} of ${t.chat === undefined ? 'bead ' : ''}${t.beadId}`);
      records.onEnded(t);
    },
    onExited: records.onExited,
    // On Windows the pid comes a moment after the start: the journal entry written at the start has none.
    onPidKnown: () => sessionsChanged(),
  });

  /** This host's live sessions as journal entries. */
  journalEntries = () =>
    host!.liveSessions().map((s) => {
      const e: JournalEntry = { hostId, sessionId: s.sessionId, beadId: s.beadId, ...(s.chat === undefined ? {} : { chat: s.chat }), startedAt: s.startedAt, trackerDir: config.trackerDir, pid: s.pid };
      // node-pty makes the child a session leader on linux and darwin, so its pid is its process group.
      if (platform !== 'win32') e.pgid = s.pid;
      return e;
    });
  let ending: Promise<EndResult> | undefined;
  const arm = () => {
    clearTimeout(idle);
    // An End host under way exits on its own, after its answer.
    if (ending) return;
    idle = setTimeout(() => void stop(0, 'idle'), idleMs);
  };

  /** The hard limit: kill what is left without waiting, keep the survivors in the journal, and exit. */
  const hardExit = () => {
    log(`still running ${endLimitMs} ms after end: the hard limit, exiting`);
    const left = host!.liveSessions();
    for (const s of left) void killTree(s.pid, { platform, log, noWait: true });
    try {
      releaseHost(jf, hostId, journalEntries().filter((e) => pidAlive(e.pid)), log);
    } catch (e) {
      log(`writing the journal failed: ${oneLine(e)}`);
    }
    removeHostFile(hf, process.pid);
    log('exit');
    process.exit(0);
  };

  /**
   * End host (RFC 0005 section 6), once: refuse starts, record each end and ask each session to stop as closing
   * its terminal does, wait up to the grace, then kill what is left with its tree. The host exits after the answer
   * (`stop`), and at the hard limit whatever is left.
   */
  const end = (): Promise<EndResult> => {
    ending ??= (async () => {
      log('ending the host on request');
      clearTimeout(idle);
      host!.refuseStarts();
      setTimeout(hardExit, endLimitMs);
      const asked = terminals!.liveSessions();
      const ids = new Set(asked.map((s) => s.terminalId));
      const left = () => terminals!.liveSessions().filter((s) => ids.has(s.terminalId));
      const deadline = Date.now() + graceMs;
      if (platform === 'win32') {
        // Closing a pseudoconsole ends its processes at once, with no chance to clean up: first ask each session to
        // quit as the engineer would, and give that the grace. What is left is closed after it.
        await terminals!.typeQuit();
        while (left().length > 0 && Date.now() < deadline) await sleep(END_POLL_MS);
        terminals!.killAll();
        const closed = Date.now() + WIN_CLOSE_MS;
        while (left().length > 0 && Date.now() < closed) await sleep(END_POLL_MS);
      } else {
        terminals!.killAll();
        while (left().length > 0 && Date.now() < deadline) await sleep(END_POLL_MS);
      }
      const stubborn = left();
      for (const s of stubborn) {
        log(`session ${s.sessionId} still runs after ${graceMs} ms: killing process ${s.pid} and its tree`);
        await killTree(s.pid, { platform, log });
      }
      log(`ended ${asked.length} session(s), killed ${stubborn.length}`);
      return { ended: asked.length, killed: stubborn.length };
    })();
    return ending;
  };
  const sessionsChanged = () => {
    if (stopping) return;
    const entries = journalEntries();
    if (entries.length === 0) arm();
    else clearTimeout(idle);
    try {
      recordHost(jf, { id: hostId, pid: process.pid }, entries, log);
    } catch (e) {
      log(`writing the journal failed: ${oneLine(e)}`);
    }
  };

  host = createHostServer({
    terminals,
    key,
    hostId,
    pipe,
    maxSessions: () => loadConfig({ env: process.env }).cockpit.maxSessions,
    log,
    onSessionsChanged: sessionsChanged,
    version,
    onEnd: end,
    onEndAnswered: () => void stop(0, 'ended on request'),
  });
  writeHostFile(hf, { protocol: 1, version, pid: process.pid, key, id: hostId, startedAt: new Date().toISOString() });
  log(`started host ${hostId}, pid ${process.pid}, version ${version}, on ${pipe}`);
  for (const s of held.splice(0)) if (!s.destroyed) serve(s);
  arm();
}
