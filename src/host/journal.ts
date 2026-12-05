import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { findTranscript } from '../core/archive.ts';
import { BEAD_ID } from '../core/create-bead.ts';
import { run } from '../core/exec.ts';
import { SESSION_ID } from '../core/naming.ts';
import { endTerminalSession } from '../core/sessions.ts';
import { writePrivateAtomic } from './atomic.ts';
import { journalFile } from './paths.ts';

/**
 * A session the host runs, as the journal keeps it: which host, which session and bead, when it
 * started, where its index lives, and the pid and process group of its terminal (`pgid` is absent
 * on win32).
 */
export type JournalEntry = {
  hostId: string;
  sessionId: string;
  beadId: string;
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
    typeof e.beadId === 'string' && BEAD_ID.test(e.beadId) &&
    typeof e.startedAt === 'string' &&
    typeof e.trackerDir === 'string' && isAbsolute(e.trackerDir) &&
    Number.isInteger(e.pid) && (e.pid as number) > 0 &&
    (e.pgid === undefined || (Number.isInteger(e.pgid) && (e.pgid as number) > 0))
  );
}

/** The journal's entries; `[]` when the file is missing or malformed. A malformed entry is dropped. */
export function readJournal(file: string): JournalEntry[] {
  try {
    const v: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const list = v !== null && typeof v === 'object' ? (v as { entries?: unknown }).entries : undefined;
    if (!Array.isArray(list)) return [];
    return list.filter(valid).map((e) => {
      const { hostId, sessionId, beadId, startedAt, trackerDir, pid, pgid } = e;
      return pgid === undefined ? { hostId, sessionId, beadId, startedAt, trackerDir, pid } : { hostId, sessionId, beadId, startedAt, trackerDir, pid, pgid };
    });
  } catch {
    return [];
  }
}

/** Write the journal atomically and user-only. */
export function writeJournal(file: string, entries: JournalEntry[]): void {
  writePrivateAtomic(file, JSON.stringify({ entries }, null, 2) + '\n');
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
  /** End the session in its index (`endTerminalSession`). */
  endSession: (e: JournalEntry) => void;
  log: (message: string) => void;
};

/**
 * Settle the sessions a dead host left. Each entry not of `keepHostId` is ended in its index. On
 * linux and darwin its process group is killed when the leader is alive and its command line names
 * the session id (a reused pid runs something else and is spared). On win32 a surviving process is
 * only logged. One failing entry is logged and does not stop the others. Returns the entries kept;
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
        if (o.alive(e.pid)) o.log(`session ${e.sessionId} of bead ${e.beadId}: process ${e.pid} survived its host and is left running`);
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
 * Settle the sessions in the journal of the host folder `dir` (`hostDir`) that no live host owns: every entry not of
 * `keepHostId` (and, with `onlyHostId`, only entries of that host) is swept (see `sweep`) and the
 * journal is written back with the rest. The host runs this at start, keeping its own id; a client
 * runs it for one host that died hard, by its id. This process's own group is spared.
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
  const all = readJournal(file);
  const keep = new Set(o.keepHostIds ?? []);
  const left = (e: JournalEntry) => keep.has(e.hostId) || (o.onlyHostId !== undefined && e.hostId !== o.onlyHostId);
  const others = all.filter(left);
  const entries = all.filter((e) => !left(e));
  if (entries.length > 0) o.log(`sweeping ${entries.length} session(s) of an earlier host`);
  const kept = await sweep({
    entries,
    platform,
    // A host is spawned detached, so it leads its own process group.
    ownPgid: process.pid,
    alive: pidAlive,
    cmdline: (pid) => cmdlineOf(pid, platform),
    killGroup: (pgid) => process.kill(-pgid, 'SIGKILL'),
    endSession: (e) => void endTerminalSession(e.trackerDir, e, (sid) => findTranscript(o.env, sid)),
    log: o.log,
  });
  writeJournal(file, [...others, ...kept]);
}
