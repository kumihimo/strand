import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { findTranscript } from '../core/archive.ts';
import { chatKey, isScope } from '../core/chats.ts';
import { BEAD_ID } from '../core/create-bead.ts';
import { run } from '../core/exec.ts';
import { SESSION_ID } from '../core/naming.ts';
import { endTerminalSession } from '../core/sessions.ts';
import { writePrivateAtomic } from './atomic.ts';
import { readHostFile } from './hostfile.ts';
import { killTree } from './kill.ts';
import { hostFile, journalFile } from './paths.ts';

/**
 * A session the host runs, as the journal keeps it: which host, which session and bead, when it
 * started, where its index lives, and the pid and process group of its terminal (`pgid` is absent
 * on win32).
 */
export type JournalEntry = {
  hostId: string;
  sessionId: string;
  beadId: string;
  /** A manager chat's scope; `beadId` is then its `chatKey`. */
  chat?: string;
  startedAt: string;
  trackerDir: string;
  pid: number;
  pgid?: number;
};

const HOST_ID = /^[0-9a-f]{32}$/;

function valid(v: unknown): v is JournalEntry {
  if (v === null || typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.hostId === 'string' && HOST_ID.test(e.hostId) &&
    typeof e.sessionId === 'string' && SESSION_ID.test(e.sessionId) &&
    typeof e.beadId === 'string' && (e.chat === undefined ? BEAD_ID.test(e.beadId) : isScope(e.chat) && e.beadId === chatKey(e.chat)) &&
    typeof e.startedAt === 'string' &&
    typeof e.trackerDir === 'string' && isAbsolute(e.trackerDir) &&
    Number.isInteger(e.pid) && (e.pid as number) > 0 &&
    (e.pgid === undefined || (Number.isInteger(e.pgid) && (e.pgid as number) > 0))
  );
}

/** A host that wrote to the journal, by id and pid, so a sweep can tell whether it still runs. */
export type JournalHost = { id: string; pid: number };

/** The whole journal: the hosts that wrote it and their sessions. */
export type Journal = { hosts: JournalHost[]; entries: JournalEntry[] };

function validHost(v: unknown): v is JournalHost {
  if (v === null || typeof v !== 'object') return false;
  const h = v as Record<string, unknown>;
  return typeof h.id === 'string' && HOST_ID.test(h.id) && Number.isInteger(h.pid) && (h.pid as number) > 0;
}

/**
 * The journal; empty when the file is missing or malformed. A malformed entry or host is dropped. A
 * journal written before hosts were recorded reads with no hosts.
 */
export function readJournalFile(file: string): Journal {
  let v: unknown;
  try {
    v = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { hosts: [], entries: [] };
  }
  const o = v !== null && typeof v === 'object' ? (v as { entries?: unknown; hosts?: unknown }) : {};
  const entries = Array.isArray(o.entries)
    ? o.entries.filter(valid).map((e) => {
        const { hostId, sessionId, beadId, chat, startedAt, trackerDir, pid, pgid } = e;
        return { hostId, sessionId, beadId, ...(chat === undefined ? {} : { chat }), startedAt, trackerDir, pid, ...(pgid === undefined ? {} : { pgid }) };
      })
    : [];
  const hosts = Array.isArray(o.hosts) ? o.hosts.filter(validHost).map(({ id, pid }) => ({ id, pid })) : [];
  return { hosts, entries };
}

/** The journal's entries; `[]` when the file is missing or malformed. A malformed entry is dropped. */
export function readJournal(file: string): JournalEntry[] {
  return readJournalFile(file).entries;
}

/** Write the journal atomically and user-only. */
export function writeJournal(file: string, entries: JournalEntry[], hosts: JournalHost[] = []): void {
  writePrivateAtomic(file, JSON.stringify({ hosts, entries }, null, 2) + '\n');
}

/** How long a journal write waits for another host's lock before it goes ahead without it. */
export const JOURNAL_LOCK_WAIT_MS = 1000;
/** A journal lock older than this is stale, whatever its pid. A holder keeps it for one read and write. */
const JOURNAL_LOCK_STALE_MS = 10_000;

/** Block the thread for `ms`: the journal is written from synchronous callbacks. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Whether the lock with body `text` (read at `mtime`) is stale: a dead holder, too old, or unreadable and old. */
function lockStale(text: string, mtime: number): boolean {
  let lock: { pid?: unknown; at?: unknown } | undefined;
  try {
    lock = JSON.parse(text) as typeof lock;
  } catch {
    lock = undefined;
  }
  const pid = lock?.pid;
  const at = typeof lock?.at === 'string' ? Date.parse(lock.at) : NaN;
  if (!Number.isInteger(pid) || (pid as number) <= 0 || !Number.isFinite(at)) return Date.now() - mtime > JOURNAL_LOCK_STALE_MS;
  if (Date.now() - at > JOURNAL_LOCK_STALE_MS) return true;
  return pid !== process.pid && !pidAlive(pid as number);
}

/** Take the lock `file` within `waitMs`, clearing a stale one; its body, or undefined when it could not be taken. */
function takeJournalLock(file: string, waitMs: number): string | undefined {
  const body = JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token: randomBytes(8).toString('hex') });
  const end = Date.now() + waitMs;
  for (;;) {
    try {
      writeFileSync(file, body, { flag: 'wx', mode: 0o600 });
      return body;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      // EPERM on win32: a lock being deleted while another handle is open. Busy, not broken.
      if (code !== 'EEXIST' && code !== 'EPERM') return undefined;
    }
    try {
      const text = readFileSync(file, 'utf8');
      // Remove it only while it is still the lock judged stale.
      if (lockStale(text, statSync(file).mtimeMs) && readFileSync(file, 'utf8') === text) {
        rmSync(file, { force: true });
        continue;
      }
    } catch {
      // Gone meanwhile, or being deleted: try again after the pause.
    }
    if (Date.now() >= end) return undefined;
    pause(10);
  }
}

/**
 * Change the journal: read it, apply `change`, write it back, under a short exclusive lock file
 * beside it, so two hosts writing at once lose nothing. A lock that cannot be taken within `waitMs`
 * is logged and the write goes ahead without it.
 */
export function updateJournal(file: string, change: (j: Journal) => Journal, log: (message: string) => void, waitMs = JOURNAL_LOCK_WAIT_MS): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const body = takeJournalLock(lock, waitMs);
  if (body === undefined) log(`the journal lock ${lock} could not be taken within ${waitMs} ms; writing the journal without it`);
  try {
    const next = change(readJournalFile(file));
    writeJournal(file, next.entries, next.hosts);
  } finally {
    if (body !== undefined) {
      try {
        if (readFileSync(lock, 'utf8') === body) rmSync(lock, { force: true });
      } catch {
        // Gone already.
      }
    }
  }
}

/** Record `host` and replace its entries with `entries`, keeping every other host's. */
export function recordHost(file: string, host: JournalHost, entries: JournalEntry[], log: (message: string) => void): void {
  updateJournal(
    file,
    (j) => ({
      hosts: [...j.hosts.filter((h) => h.id !== host.id), { id: host.id, pid: host.pid }],
      entries: [...j.entries.filter((e) => e.hostId !== host.id), ...entries],
    }),
    log,
  );
}

/**
 * A stopping host: drop its record and keep only its `survivors`, which the next sweep settles,
 * leaving every other host's entries.
 */
export function releaseHost(file: string, hostId: string, survivors: JournalEntry[], log: (message: string) => void): void {
  updateJournal(
    file,
    (j) => ({
      hosts: j.hosts.filter((h) => h.id !== hostId),
      entries: [...j.entries.filter((e) => e.hostId !== hostId), ...survivors],
    }),
    log,
  );
}

/** Whether a command line runs the session host (`.../src/host/run.ts --config-dir ...`). */
function isHostCommand(cmd: string): boolean {
  return /[\\/]src[\\/]host[\\/]run\.ts(\s|$)/.test(cmd) && /(^|\s)--config-dir(\s|=|$)/.test(cmd);
}

/**
 * Whether the host process `pid` still runs. On win32 a live pid is enough; on linux and darwin its
 * command line must also be a strand host, so a reused pid does not keep a dead host's sessions.
 */
export async function liveHost(
  pid: number,
  platform: NodeJS.Platform,
  alive: (pid: number) => boolean = pidAlive,
  cmdline: (pid: number) => Promise<string | undefined> | string | undefined = (p) => cmdlineOf(p, platform),
): Promise<boolean> {
  if (!alive(pid)) return false;
  if (platform !== 'linux' && platform !== 'darwin') return true;
  const cmd = await cmdline(pid);
  return cmd !== undefined && isHostCommand(cmd);
}

/**
 * The command line of process `pid`: `/proc/<pid>/cmdline` on linux, `ps -o args= -p <pid>` on
 * darwin, undefined elsewhere or on any error.
 */
export async function cmdlineOf(pid: number, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  try {
    if (platform === 'linux') {
      const text = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0').filter((x) => x !== '').join(' ');
      return text === '' ? undefined : text;
    }
    if (platform === 'darwin') {
      const r = await run('ps', ['-o', 'args=', '-p', String(pid)], { timeoutMs: 5000 });
      const text = r.stdout.trim();
      return r.code === 0 && text !== '' ? text : undefined;
    }
    if (platform === 'win32' && Number.isSafeInteger(pid) && pid > 0) {
      // CIM is the one built-in way to read another process's command line; it takes about a second.
      const query = `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`;
      const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', query], { timeoutMs: 10_000 });
      const text = r.stdout.trim();
      return r.code === 0 && text !== '' ? text : undefined;
    }
  } catch {
    // Gone, or not readable: no answer.
  }
  return undefined;
}

/** What `sweep` needs; every effect is injected. */
export type SweepOptions = {
  entries: JournalEntry[];
  /** Entries of this host are left alone and returned. */
  keepHostId?: string;
  platform: NodeJS.Platform;
  /** The sweeping host's own process group: never killed. */
  ownPgid?: number;
  alive: (pid: number) => boolean;
  cmdline: (pid: number) => Promise<string | undefined> | string | undefined;
  /** Kill the whole process group `pgid` (`process.kill(-pgid, 'SIGKILL')`). */
  killGroup: (pgid: number) => void;
  /** Kill process `pid` and its tree (`killTree`): win32, which has no process groups. */
  killTree: (pid: number) => Promise<void> | void;
  /** End the session in its index (`endTerminalSession`). */
  endSession: (e: JournalEntry) => void;
  log: (message: string) => void;
};

/**
 * Settle the sessions a dead host left. Each entry not of `keepHostId` is ended in its index. On
 * linux and darwin its process group is killed when the leader is alive and its command line names
 * the session id (a reused pid runs something else and is spared). On win32, with no process groups,
 * the session's process and its tree are killed on the same check. One failing entry is logged and does not stop the others. Returns the entries kept;
 * the caller writes the journal back.
 */
export async function sweep(o: SweepOptions): Promise<JournalEntry[]> {
  const kept: JournalEntry[] = [];
  for (const e of o.entries) {
    if (o.keepHostId !== undefined && e.hostId === o.keepHostId) {
      kept.push(e);
      continue;
    }
    try {
      o.endSession(e);
    } catch (err) {
      o.log(`session ${e.sessionId}: ending it failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      if (o.platform === 'win32') {
        if (e.pid <= 1 || e.pid === o.ownPgid) {
          o.log(`session ${e.sessionId}: refusing to kill process ${e.pid}`);
        } else if (o.alive(e.pid)) {
          const cmd = await o.cmdline(e.pid);
          if (cmd !== undefined && cmd.includes(e.sessionId)) {
            await o.killTree(e.pid);
            o.log(`session ${e.sessionId} of bead ${e.beadId}: killed process ${e.pid} and its tree, left by a dead host`);
          } else {
            o.log(`session ${e.sessionId}: process ${e.pid} no longer names the session and is left alone`);
          }
        }
      } else if (e.pgid !== undefined) {
        if (e.pgid <= 1 || e.pgid === o.ownPgid) {
          o.log(`session ${e.sessionId}: refusing to kill process group ${e.pgid}`);
        } else if (o.alive(e.pgid)) {
          const cmd = await o.cmdline(e.pgid);
          if (cmd !== undefined && cmd.includes(e.sessionId)) {
            o.killGroup(e.pgid);
            o.log(`session ${e.sessionId} of bead ${e.beadId}: killed process group ${e.pgid} left by a dead host`);
          }
        }
      }
    } catch (err) {
      o.log(`session ${e.sessionId}: sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return kept;
}

/** Whether a process with this pid exists (EPERM means it does, owned by someone else). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Settle the sessions in the journal of the host folder `dir` (`hostDir`) that no live host owns. Kept: the entries
 * of `keepHostIds`, of every host the journal records whose pid is alive (`liveHost`), and of the host host.json
 * names while its pid is alive (a journal written before hosts were recorded). With `onlyHostId`, only that host's
 * entries are looked at. The rest are swept (see `sweep`), then removed from the journal with their hosts' records,
 * under the journal lock, so a write another host made meanwhile stays. The host runs this at start, keeping its
 * own id; a client runs it for one host that died hard, by its id. This process's own group is spared.
 */
export async function sweepDeadHosts(o: {
  dir: string;
  keepHostIds?: readonly string[];
  onlyHostId?: string;
  log: (message: string) => void;
  env: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): Promise<void> {
  const platform = o.platform ?? process.platform;
  const file = journalFile(o.dir);
  const journal = readJournalFile(file);
  const inScope = (id: string) => o.onlyHostId === undefined || id === o.onlyHostId;
  const keep = new Set(o.keepHostIds ?? []);
  const named = readHostFile(hostFile(o.dir));
  if (named && inScope(named.id) && !keep.has(named.id) && named.pid !== process.pid && pidAlive(named.pid)) {
    keep.add(named.id);
    o.log(`host ${named.id} named in host.json is alive (pid ${named.pid}); its sessions are not swept`);
  }
  const dead: JournalHost[] = [];
  for (const h of journal.hosts) {
    if (!inScope(h.id) || keep.has(h.id)) continue;
    if (await liveHost(h.pid, platform)) {
      keep.add(h.id);
      o.log(`host ${h.id} recorded in the journal is alive (pid ${h.pid}); its sessions are not swept`);
    } else {
      dead.push(h);
    }
  }
  const entries = journal.entries.filter((e) => inScope(e.hostId) && !keep.has(e.hostId));
  if (entries.length > 0) o.log(`sweeping ${entries.length} session(s) of an earlier host`);
  await sweep({
    entries,
    platform,
    // A host is spawned detached, so it leads its own process group.
    ownPgid: process.pid,
    alive: pidAlive,
    cmdline: (pid) => cmdlineOf(pid, platform),
    killGroup: (pgid) => process.kill(-pgid, 'SIGKILL'),
    killTree: (pid) => killTree(pid, { platform, log: o.log }),
    endSession: (e) => void endTerminalSession(e.trackerDir, e, (sid) => findTranscript(o.env, sid)),
    log: o.log,
  });
  if (entries.length === 0 && dead.length === 0) return;
  const swept = new Set(entries.map((e) => `${e.hostId} ${e.sessionId}`));
  updateJournal(
    file,
    (j) => ({
      hosts: j.hosts.filter((h) => !dead.some((d) => d.id === h.id && d.pid === h.pid)),
      entries: j.entries.filter((e) => !swept.has(`${e.hostId} ${e.sessionId}`)),
    }),
    o.log,
  );
}
