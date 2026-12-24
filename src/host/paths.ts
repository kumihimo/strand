import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { stateDirOf } from '../core/config.ts';

/** The longest socket path we accept, in UTF-8 bytes (sockaddr_un holds 104 on macOS and 108 on Linux). */
const MAX_SOCKET_BYTES = 100;

/**
 * The host's own folder, which every path below takes as `configDir`: the strand config folder, or its `dev` folder
 * for a dev cockpit (`stateDirOf`), so a checkout's host never meets the installed app's. The socket hash follows it.
 */
export function hostDir(configDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  return stateDirOf(configDir, env, platform);
}

/** The folder for the host's lock, journal, log and fallback socket: `<config dir>/run`. */
export function runDir(configDir: string): string {
  return path.join(configDir, 'run');
}

/** The lock file that makes one host start at a time. */
export function lockFile(configDir: string): string {
  return path.join(runDir(configDir), 'host.lock');
}

/** The journal of sessions the host keeps across its own restarts. */
export function journalFile(configDir: string): string {
  return path.join(runDir(configDir), 'host-sessions.json');
}

/** The host's log file. */
export function logFile(configDir: string): string {
  return path.join(runDir(configDir), 'host.log');
}

/** `host.json` beside the strand config: how a client finds and authenticates to the running host. */
export function hostFile(configDir: string): string {
  return path.join(configDir, 'host.json');
}

/**
 * The first 16 hex digits of sha256 over `user`, a NUL and the resolved config dir. On win32 the
 * dir is lower-cased, since paths there compare case-insensitively.
 */
export function hostHash(user: string, configDir: string, platform: NodeJS.Platform): string {
  const dir = platform === 'win32' ? path.win32.resolve(configDir).toLowerCase() : path.posix.resolve(configDir);
  return createHash('sha256').update(`${user}\0${dir}`).digest('hex').slice(0, 16);
}

/**
 * Where the host listens. win32: the named pipe `\\.\pipe\strand-host-<hash>`. Elsewhere a socket
 * under `$XDG_RUNTIME_DIR/strand` (linux) or `$TMPDIR/strand` (darwin), else, or when that path is
 * over 100 bytes, in the run folder. Throws when even that is too long.
 */
export function pipePath(o: { platform: NodeJS.Platform; env: NodeJS.ProcessEnv; configDir: string; user: string }): string {
  const h = hostHash(o.user, o.configDir, o.platform);
  if (o.platform === 'win32') return `\\\\.\\pipe\\strand-host-${h}`;
  const name = `host-${h}.sock`;
  const base = o.platform === 'darwin' ? o.env.TMPDIR : o.env.XDG_RUNTIME_DIR;
  if (base) {
    const preferred = path.posix.join(base, 'strand', name);
    if (Buffer.byteLength(preferred, 'utf8') <= MAX_SOCKET_BYTES) return preferred;
  }
  // Joined as POSIX, as the preferred path is: this branch never runs on Windows, and runDir uses the host's separator.
  const fallback = path.posix.join(o.configDir, 'run', name);
  if (Buffer.byteLength(fallback, 'utf8') > MAX_SOCKET_BYTES) {
    throw new Error(`The host socket path is too long (over ${MAX_SOCKET_BYTES} bytes): ${fallback}. Use a shorter STRAND_CONFIG_DIR.`);
  }
  return fallback;
}

/**
 * Make `dir` (and its parents) with mode 0700 when it is new. POSIX: throws when it is a symbolic
 * link or not a folder, is not owned by `uid` (default: this process's user), or group or others
 * can reach it. win32: only creates it, the folder ACL decides.
 */
export function ensurePrivateDir(dir: string, o: { uid?: number } = {}): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') return;
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) throw new Error(`${dir} is a symbolic link. It must be a folder.`);
  if (!st.isDirectory()) throw new Error(`${dir} is no folder. It must be one.`);
  const uid = o.uid ?? process.getuid!();
  if (st.uid !== uid) throw new Error(`${dir} belongs to another user (uid ${st.uid}). It must be yours (uid ${uid}).`);
  if (st.mode & 0o077) {
    throw new Error(`${dir} can be read by others (mode ${(st.mode & 0o777).toString(8)}). Run chmod 700 on it.`);
  }
}
