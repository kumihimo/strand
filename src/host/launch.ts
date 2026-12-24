// Finding and starting the session host (RFC 0005 sections 1 and 3). Any Strand client starts the
// host through here, under the start lock, so two clients never spawn two hosts. Nothing here
// imports the cockpit or Electron.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { userInfo } from 'node:os';
import path from 'node:path';
import { homeDir } from '../core/config.ts';
import { vendorExe } from '../core/vendor.ts';
import { connectHost, HostNotAnsweringError, type HostClient } from './client.ts';
import { ensureHostCopy, hostCopiesDir, isPackaged, pruneHostCopies, rootVersion } from './copy.ts';
import { readHostFile, removeHostFile, type HostInfo } from './hostfile.ts';
import { liveHost, pidAlive, sweepDeadHosts } from './journal.ts';
import { killTree } from './kill.ts';
import { createLog } from './log.ts';
import { ensurePrivateDir, hostDir, hostFile, lockFile, logFile, pipePath, runDir } from './paths.ts';
import { HandshakeTimeoutError } from './protocol.ts';

/** A start lock older than this is stale, whatever its pid. */
export const STALE_LOCK_MS = 30_000;
/** A lock that cannot be read yet may be one another launcher is still writing: it is stale only after this. */
const UNREADABLE_GRACE_MS = 1000;
/** How long a launcher waits for a host by default, its own or another launcher's. */
export const DEFAULT_WAIT_MS = 10_000;
const POLL_MS = 100;
/** How long the check of a host's pipe waits for a connect. */
const PROBE_MS = 2000;

/** Spawns the host process; `child_process.spawn` by default. */
export type SpawnHost = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/** Options for {@link ensureHost}. */
export type EnsureHostOptions = {
  configDir: string;
  /**
   * The folder holding `src/host/run.ts` and `src/cli/strand.ts`. In a packaged app (see `isPackaged`) the host
   * runs from its per-version copy of this folder instead (ADR 0037).
   */
  root: string;
  /** The host's environment, and where the pipe path is derived from. */
  env: NodeJS.ProcessEnv;
  /** The Node that runs the host (default: the copy's bundled Node when packaged, else `process.execPath`). */
  node?: string;
  spawn?: SpawnHost;
  platform?: NodeJS.Platform;
  /** The clock for the lock's time and age (ms). */
  now?: () => number;
  /** How long to wait for a host to answer (default 10 s). */
  waitMs?: number;
  /** A test seam: called after a lock was judged stale and before it is cleared. */
  beforeClear?: () => void;
  /** Called with true when a packaged start begins making its per-version copy, and with false when that ends. */
  onPreparing?: (preparing: boolean) => void;
};

/** Where and with which Node the host runs: the checkout, or a packaged app's per-version copy. */
type Runtime = { root: string; node: string; packaged: boolean };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The pipe of the host whose folder is `dir` (`hostDir`), for this user, or undefined when no valid path exists. */
function pipeFor(dir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined {
  try {
    return pipePath({ platform, env, configDir: dir, user: userInfo().username });
  } catch {
    return undefined;
  }
}

/**
 * A control connection to the running host of `configDir`, or undefined when `host.json` is missing
 * or bad or the connect or handshake fails. Throws a HostNotAnsweringError when the pipe takes the
 * connection but no handshake answer comes within 2 s: a hung host, which another start must not
 * replace (RFC 0005 section 3). It never starts anything.
 */
export async function findHost(configDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Promise<HostClient | undefined> {
  const dir = hostDir(configDir, env, platform);
  const info = readHostFile(hostFile(dir));
  const pipe = pipeFor(dir, env, platform);
  if (!info || !pipe) return undefined;
  try {
    return await connectHost(pipe, { key: info.key }, 'control');
  } catch (e) {
    if (e instanceof HandshakeTimeoutError) throw new HostNotAnsweringError();
    return undefined;
  }
}

/** {@link findHost}, with a host that does not answer yet counted as none: for polling a host that is starting. */
async function findReady(configDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<HostClient | undefined> {
  try {
    return await findHost(configDir, env, platform);
  } catch (e) {
    if (e instanceof HostNotAnsweringError) return undefined;
    throw e;
  }
}

type Lock = { taken: true; body: string } | { taken: false; stale: boolean; text?: string };

/**
 * Whether the lock is stale: unreadable (after a grace), older than STALE_LOCK_MS, or of a dead
 * pid; our own pid is not. `text` is the body judged, undefined when the file was gone.
 */
function lockStale(file: string, now: () => number): { stale: boolean; text?: string } {
  let text: string;
  let mtime: number;
  try {
    text = readFileSync(file, 'utf8');
    mtime = statSync(file).mtimeMs;
  } catch {
    // Gone meanwhile: the next take decides.
    return { stale: true };
  }
  let lock: { pid?: unknown; at?: unknown } | undefined;
  try {
    lock = JSON.parse(text) as typeof lock;
  } catch {
    lock = undefined;
  }
  const pid = lock?.pid;
  const at = typeof lock?.at === 'string' ? Date.parse(lock.at) : NaN;
  if (!Number.isInteger(pid) || (pid as number) <= 0 || !Number.isFinite(at)) return { stale: now() - mtime > UNREADABLE_GRACE_MS, text };
  if (now() - at > STALE_LOCK_MS) return { stale: true, text };
  if (pid === process.pid) return { stale: false, text };
  return { stale: !pidAlive(pid as number), text };
}

/**
 * Whether a failed exclusive create means the lock is busy rather than broken. On Windows a file
 * that one launcher has deleted while another still has it open stays, delete-pending, until that
 * handle closes, and creating it meanwhile fails with EPERM instead of EEXIST.
 */
export function lockBusy(e: unknown, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && (e as NodeJS.ErrnoException | undefined)?.code === 'EPERM';
}

/** Create the lock exclusively, user-only, holding our pid and the time; or say whether the one there is stale. */
function takeLock(file: string, now: () => number): Lock {
  const body = JSON.stringify({ pid: process.pid, at: new Date(now()).toISOString() });
  try {
    writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
    return { taken: true, body };
  } catch (e) {
    // Being deleted: neither ours nor stale, so wait and look again.
    if (lockBusy(e, process.platform)) return { taken: false, stale: false };
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  return { taken: false, ...lockStale(file, now) };
}

/** Remove the lock, but only while it is still the one we wrote. */
function releaseLock(file: string, body: string): void {
  try {
    if (readFileSync(file, 'utf8') === body) rmSync(file, { force: true });
  } catch {
    // Gone already.
  }
}

/**
 * Remove the stale lock whose body was `judged`, and nothing else. Another launcher may have
 * cleared the same stale lock and taken its own meanwhile, so the lock is first renamed aside and
 * read: a different body is put back (without overwriting a newer lock) and counts as not cleared.
 */
export function clearStale(file: string, judged: string): boolean {
  const aside = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.stale`;
  try {
    renameSync(file, aside);
  } catch {
    // Gone: someone else cleared it.
    return false;
  }
  try {
    if (readFileSync(aside, 'utf8') === judged) return true;
    try {
      // A hard link does not overwrite: a lock taken since stays.
      linkSync(aside, file);
    } catch {
      // A newer lock is in place; theirs is lost, and its holder's release finds nothing to remove.
    }
    return false;
  } catch {
    return false;
  } finally {
    rmSync(aside, { force: true });
  }
}

/** Take the lock, clearing a stale one once (`cleared` records that it was). */
function takeOrClear(file: string, now: () => number, cleared: { done: boolean }, beforeClear?: () => void): Lock {
  const l = takeLock(file, now);
  if (l.taken || !l.stale || cleared.done) return l;
  cleared.done = true;
  beforeClear?.();
  // A lock that vanished needs no clearing; one replaced since we judged it is not ours to remove.
  if (l.text !== undefined && !clearStale(file, l.text)) return { taken: false, stale: false };
  return takeLock(file, now);
}

/** With the lock held: spawn the host detached, its output to the host log, and wait for it to answer. */
async function spawnHost(o: EnsureHostOptions, platform: NodeJS.Platform, waitMs: number, runtime: Runtime): Promise<HostClient> {
  const find = () => findHost(o.configDir, o.env, platform);
  // Another launcher may have finished between our first look and the lock. A hung host throws: none is spawned.
  const ready = await find();
  if (ready) return ready;
  const poll = () => findReady(o.configDir, o.env, platform);
  // The host gets the config folder itself, for config.json; it finds its own folder from the env as we do.
  const configDir = path.resolve(o.configDir);
  const log = logFile(hostDir(configDir, o.env, platform));
  const { root, node, packaged } = runtime;
  createLog(log)(`launcher ${process.pid}: starting the host from ${root}`);
  const fd = openSync(log, 'a', 0o600);
  let child: ChildProcess;
  try {
    const spawn = o.spawn ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts));
    child = spawn(node, [path.join(root, 'src', 'host', 'run.ts'), '--config-dir', configDir, '--root', root], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
      env: o.env,
      shell: false,
    });
  } finally {
    // The child has its own copy of the descriptor.
    closeSync(fd);
  }
  let ended: string | undefined;
  child.once('error', (e) => (ended = `could not be started (${e.message})`));
  child.once('exit', (code, signal) => (ended = `exited (${code ?? signal})`));
  child.unref();
  const deadline = Date.now() + waitMs;
  for (;;) {
    // A host that is still starting may not answer its first handshake in time: wait on.
    const c = await poll();
    if (c) {
      if (packaged) pruneOtherCopies({ configDir, root: o.root, env: o.env, platform });
      return c;
    }
    if (ended !== undefined) throw new Error(`The session host ${ended} before it answered. Its log is ${log}.`);
    if (Date.now() >= deadline) throw new Error(`The session host did not answer within ${waitMs / 1000} s. Its log is ${log}.`);
    await sleep(POLL_MS);
  }
}

/**
 * Where the host runs from. A checkout: `root` itself and this Node. A packaged app: its per-version copy, made
 * now when it is not complete, and the copy's bundled Node, so nothing the host or a session loads stays in the
 * install folder (ADR 0037).
 */
async function hostRuntime(o: EnsureHostOptions, platform: NodeJS.Platform): Promise<Runtime> {
  const root = path.resolve(o.root);
  if (!isPackaged(root)) return { root, node: o.node ?? process.execPath, packaged: false };
  let copying = false;
  try {
    const copy = await ensureHostCopy({
      root,
      base: copiesDir(o.env, platform),
      version: rootVersion(root),
      onCopy: () => {
        copying = true;
        o.onPreparing?.(true);
      },
    });
    return { root: copy, node: o.node ?? vendorExe('node', copy, platform), packaged: true };
  } finally {
    if (copying) o.onPreparing?.(false);
  }
}

const copiesDir = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => hostCopiesDir(platform, env, homeDir(env, platform));

/**
 * In a packaged app, delete the host copies of every version except this app's and that of the live host
 * `host.json` names. Returns the names deleted; a checkout deletes nothing. Never throws: a copy that cannot go
 * is logged to the host log and tried again next time.
 */
export function pruneOtherCopies(o: { configDir: string; root: string; env: NodeJS.ProcessEnv; platform?: NodeJS.Platform }): string[] {
  const dir = hostDir(o.configDir, o.env, o.platform);
  const log = createLog(logFile(dir));
  try {
    const root = path.resolve(o.root);
    if (!isPackaged(root)) return [];
    const keep = [rootVersion(root)];
    const live = readHostFile(hostFile(dir));
    if (live && pidAlive(live.pid)) keep.push(live.version);
    return pruneHostCopies({ base: copiesDir(o.env, o.platform ?? process.platform), keep, log });
  } catch (e) {
    log(`could not prune the host copies: ${(e as Error).message}`);
    return [];
  }
}

async function launch(o: EnsureHostOptions): Promise<HostClient> {
  const platform = o.platform ?? process.platform;
  const now = o.now ?? Date.now;
  const waitMs = o.waitMs ?? DEFAULT_WAIT_MS;
  // A hung host throws a HostNotAnsweringError here: starting a second one beside it would fail or squat its name.
  const running = await findHost(o.configDir, o.env, platform);
  if (running) return running;
  const find = () => findReady(o.configDir, o.env, platform);
  // The copy can take longer than a stale lock's 30 s on a slow disk: make it before taking the lock. Two
  // launchers copying at once is safe, since each copies into a folder of its own and renames it into place.
  const runtime = await hostRuntime(o, platform);
  const dir = hostDir(o.configDir, o.env, platform);
  ensurePrivateDir(runDir(dir));
  const file = lockFile(dir);
  const cleared = { done: false };
  const deadline = Date.now() + waitMs;
  for (;;) {
    const l = takeOrClear(file, now, cleared, o.beforeClear);
    if (l.taken) {
      try {
        return await spawnHost(o, platform, waitMs, runtime);
      } finally {
        releaseLock(file, l.body);
      }
    }
    // Another launcher is starting the host: use it once it answers.
    const c = await find();
    if (c) return c;
    if (Date.now() >= deadline) {
      throw new Error(`Another Strand process is starting the session host, and it did not answer within ${waitMs / 1000} s. Try again, or delete ${file}.`);
    }
    await sleep(POLL_MS);
  }
}

/** Launches in flight in this process, by resolved host folder. */
const inflight = new Map<string, Promise<HostClient>>();

/**
 * A control connection to the host of `configDir`, starting the host when none answers. The start
 * runs under `<run>/host.lock` (created exclusively, holding our pid and the time): a lock of
 * another live launcher means wait for its host; a lock of a dead pid, an unreadable one or one
 * older than 30 s is removed once. Then the host is spawned detached and waited for. Concurrent
 * calls in one process share one start; each caller gets its own connection.
 */
export async function ensureHost(o: EnsureHostOptions): Promise<HostClient> {
  const key = path.resolve(hostDir(o.configDir, o.env, o.platform));
  const pending = inflight.get(key);
  if (pending) {
    await pending;
    const c = await findHost(o.configDir, o.env, o.platform);
    if (!c) throw new Error('The session host stopped just after it started. Try again.');
    return c;
  }
  const p = launch(o);
  inflight.set(key, p);
  try {
    return await p;
  } finally {
    inflight.delete(key);
  }
}

/** Whether nothing listens on `pipe`: true only for ENOENT or ECONNREFUSED, the marks of a host that died. */
function refuses(pipe: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection(pipe);
    const timer = setTimeout(() => {
      s.destroy();
      resolve(false);
    }, PROBE_MS);
    s.once('connect', () => {
      clearTimeout(timer);
      s.destroy();
      resolve(false);
    });
    s.once('error', (e: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      resolve(e.code === 'ENOENT' || e.code === 'ECONNREFUSED');
    });
  });
}

/**
 * Settle a host that died hard: when `host.json` names a pid that is gone, or a pipe that refuses
 * connections, end its own sessions as a starting host would (`sweepDeadHosts`) and remove the file.
 * It runs under the start lock; while another launcher holds it, that launcher's host sweeps
 * instead. Returns whether it swept. It never starts anything. With `failed` its sessions count as failed.
 */
export async function sweepIfDead(configDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform, failed?: true): Promise<boolean> {
  const dir = hostDir(configDir, env, platform);
  const file = hostFile(dir);
  const info = readHostFile(file);
  if (!info) return false;
  const pipe = pipeFor(dir, env, platform);
  if (pidAlive(info.pid) && (pipe === undefined || !(await refuses(pipe)))) return false;
  ensurePrivateDir(runDir(dir));
  const lock = lockFile(dir);
  const l = takeOrClear(lock, Date.now, { done: false });
  if (!l.taken) return false;
  try {
    return await sweepLocked(dir, info, env, platform, failed);
  } finally {
    releaseLock(lock, l.body);
  }
}

/** Settle the dead host of `info`, with the start lock held. */
async function sweepLocked(dir: string, info: HostInfo, env: NodeJS.ProcessEnv, platform: NodeJS.Platform, failed?: true): Promise<boolean> {
  const file = hostFile(dir);
  // A new host may have written its file meanwhile.
  if (readHostFile(file)?.pid !== info.pid) return false;
  const log = createLog(logFile(dir));
  log(`host ${info.pid} is gone; sweeping its sessions`);
  // Only the dead host's own sessions: an entry of another host is not this one's to end.
  await sweepDeadHosts({ dir, onlyHostId: info.id, log, env, platform, failed });
  removeHostFile(file, info.pid);
  return true;
}

/**
 * For a look of the running app: a host whose process is gone died under it, so its sessions failed (ADR 0059). One that is
 * found dead at the start of the app went with the PC or the login, and `sweepIfDead` alone settles it.
 */
export async function failDeadHost(configDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const info = readHostFile(hostFile(hostDir(configDir, env, platform)));
  return info !== undefined && !pidAlive(info.pid) && (await sweepIfDead(configDir, env, platform, true));
}

/** How long `killHungHost` waits for the killed host to go. */
const HUNG_KILL_WAIT_MS = 5000;

/**
 * End a host that does not answer (RFC 0005 section 3), after the user confirmed: kill the pid in `host.json`
 * with its tree (taskkill /T /F on win32, its process group elsewhere), wait for it to go, then settle it as a
 * dead host (`sweepIfDead`): its sessions' ends are recorded, their process groups killed on linux and darwin, and
 * host.json removed. On linux and darwin the pid must still run a host (`liveHost`), so a reused pid is spared.
 * Returns whether it killed the host.
 */
export async function killHungHost(
  configDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  deps: { kill?: (pid: number) => Promise<void>; waitMs?: number } = {},
): Promise<boolean> {
  const dir = hostDir(configDir, env, platform);
  const info = readHostFile(hostFile(dir));
  if (!info || info.pid === process.pid) return false;
  if (!(await liveHost(info.pid, platform))) {
    await sweepIfDead(configDir, env, platform);
    return false;
  }
  // Held from before the kill: a look of the app (`failDeadHost`) must not find it dead first and count its sessions as failed.
  ensurePrivateDir(runDir(dir));
  const lock = lockFile(dir);
  const l = takeOrClear(lock, Date.now, { done: false });
  try {
    await (deps.kill ?? ((pid) => killTree(pid, { platform })))(info.pid);
    const end = Date.now() + (deps.waitMs ?? HUNG_KILL_WAIT_MS);
    while (pidAlive(info.pid) && Date.now() < end) await sleep(POLL_MS);
    if (pidAlive(info.pid)) return false;
    if (l.taken) await sweepLocked(dir, info, env, platform);
  } finally {
    if (l.taken) releaseLock(lock, l.body);
  }
  if (!l.taken) await sweepIfDead(configDir, env, platform);
  return true;
}
