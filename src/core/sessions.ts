import { mkdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomic } from './binding.ts';
import { leave } from './presence.ts';
import { assertSafeSegment, stateDir, stateEntries, stateFile } from './state.ts';

export { assertSafeSegment };

type EntryBase = {
  sessionId: string;
  startedAt: string;
  endedAt?: string;
  transcriptPath?: string;
  /** ISO time at which its terminal ended by a fault of its own, not by a stop of the engineer's (ADR 0059). Gone when it is resumed. */
  failedAt?: string;
  archived?: boolean;
  /** Bytes of the transcript that were archived: one that is longer now has more to archive. */
  archivedSize?: number;
  /** The session this one took over in the same terminal (a /clear): the cockpit ends the whole chain. */
  replaces?: string;
  /** ISO time since when the session has stopped and waits for the engineer. Absent while it works, and once it ended. */
  needsYou?: string;
  /**
   * Claude Code shows a dialog that waits for the engineer: a permission prompt, a question, a plan to approve. A
   * line typed into the terminal now would answer it, so the cockpit types nothing. Set only with needsYou.
   */
  dialog?: boolean;
  /**
   * The last prompt: when it was sent, and whether it left the prompt empty. A prompt sent while Claude waited at its
   * prompt takes the whole text with it. One sent while it worked was queued, and what was typed after it may still
   * stand there. `sent` has the times of those before it: a prompt can come from elsewhere, and what the engineer sent before
   * it was sent all the same. Absent until the first prompt of a run (ADR 0057).
   */
  prompt?: { at: string; empty: boolean; sent?: string[] };
  /**
   * The dialogs since the last prompt, oldest first: when a hook told that Claude Code asks, and the first proof after it
   * that it was over (a tool ran, or the turn ended). The session host tells by them which keys were an answer (ADR 0057).
   * One of a subagent names it (`agent`) and the tool call it asks for (`call`): it is over when that ran or the agent ended.
   */
  dialogs?: { at: string; over?: string; agent?: string; call?: string }[];
  /** The id (32 lower-case hex) of the session host that runs the session, so a later host can tell its sessions from a dead host's. */
  host?: string;
};

/** A session that works a bead. */
export type SessionEntry = EntryBase & {
  beadId: string;
  branch?: string;
  /**
   * The bead's worktree the session began in (ADR 0043). Claude Code keeps a transcript under the folder its session
   * began in, so a resume must start there. Absent: the bead's repo folder.
   */
  cwd?: string;
};

/**
 * A manager chat's session. It has no `beadId`, so nothing that lists a bead's sessions finds it, and an older
 * Strand, which drops an entry without one, does not either.
 */
export type ManagerEntry = EntryBase & {
  manager: true;
  /** `workspace`, or the id of the epic or milestone. */
  scope: string;
  /** Released: no longer offered to resume, and refused when asked for. */
  released?: boolean;
};

export type AnyEntry = SessionEntry | ManagerEntry;

export const isManager = (e: AnyEntry): e is ManagerEntry => 'manager' in e;

const HOST_ID = /^[0-9a-f]{32}$/;

const SUB = 'sessions';

/** Where index entries are written. */
function indexDir(trackerDir: string): string {
  return stateDir(trackerDir, SUB);
}

/** Where the session's entry is read: `.strand/`, else the pre-rename `.sdlc/`. Writes go to indexDir. */
function entryPath(trackerDir: string, sessionId: string): string {
  assertSafeSegment(sessionId, 'session id');
  return stateFile(trackerDir, SUB, `${sessionId}.json`);
}

/** Every entry of the index, bead and manager sessions, from both folders, each session once. */
function everyEntry(trackerDir: string): AnyEntry[] {
  const out: AnyEntry[] = [];
  for (const { name, path } of stateEntries(trackerDir, SUB)) {
    if (!name.endsWith('.json')) continue;
    const e = readEntry(path);
    if (e) out.push(e);
  }
  return out;
}

/** The bead sessions of the index: manager chats are not bead work. */
function allEntries(trackerDir: string): SessionEntry[] {
  return everyEntry(trackerDir).filter((e): e is SessionEntry => !isManager(e));
}

const oldestFirst = (a: EntryBase, b: EntryBase) => a.startedAt.localeCompare(b.startedAt);

function readEntry(file: string): AnyEntry | undefined {
  try {
    const e = JSON.parse(readFileSync(file, 'utf8'));
    const opt = (v: unknown) => v === undefined || typeof v === 'string';
    if (
      e && typeof e.sessionId === 'string' && typeof e.startedAt === 'string' &&
      (e.manager === true
        ? typeof e.scope === 'string' && (e.released === undefined || typeof e.released === 'boolean')
        : e.manager === undefined && typeof e.beadId === 'string') &&
      opt(e.endedAt) && opt(e.transcriptPath) && opt(e.branch) && opt(e.replaces) && opt(e.needsYou) &&
      (e.archived === undefined || typeof e.archived === 'boolean') && (e.dialog === undefined || typeof e.dialog === 'boolean')
    ) {
      assertSafeSegment(e.sessionId, 'session id');
      assertSafeSegment(e.manager ? e.scope : e.beadId, 'bead id');
      if (e.replaces !== undefined) assertSafeSegment(e.replaces, 'session id');
      if (e.cwd !== undefined && typeof e.cwd !== 'string') delete e.cwd;
      if (typeof e.archivedSize !== 'number') delete e.archivedSize;
      if (typeof e.failedAt !== 'string') delete e.failedAt;
      if (e.prompt !== undefined && !(typeof e.prompt?.at === 'string' && typeof e.prompt.empty === 'boolean' && (e.prompt.sent === undefined || (Array.isArray(e.prompt.sent) && e.prompt.sent.every((t: unknown) => typeof t === 'string'))))) delete e.prompt;
      if (e.dialogs !== undefined && !(Array.isArray(e.dialogs) && e.dialogs.every((d: Record<string, unknown> | null) => typeof d?.at === 'string' && opt(d.over) && opt(d.agent) && opt(d.call)))) delete e.dialogs;
      // A malformed host is dropped, not the entry: the session stays visible.
      if (e.host !== undefined && !(typeof e.host === 'string' && HOST_ID.test(e.host))) delete e.host;
      return e as AnyEntry;
    }
  } catch {
    // unreadable or malformed: treated as absent
  }
  return undefined;
}

/**
 * Write an entry to the index (also used to mark entries archived): a temp file, then a rename over the old one, so
 * a reader or a crash never sees half an entry, which would read as no entry at all.
 */
export function writeEntry(trackerDir: string, e: AnyEntry): void {
  assertSafeSegment(e.sessionId, 'session id');
  const file = join(indexDir(trackerDir), `${e.sessionId}.json`);
  mkdirSync(indexDir(trackerDir), { recursive: true });
  writeAtomic(file, JSON.stringify(e, null, 2) + '\n');
}

export function recordStart(trackerDir: string, e: { sessionId: string; beadId: string; branch?: string; replaces?: string; host?: string; cwd?: string }): void {
  assertSafeSegment(e.beadId, 'bead id');
  if (e.replaces !== undefined) assertSafeSegment(e.replaces, 'session id');
  const entry: SessionEntry = { sessionId: e.sessionId, beadId: e.beadId, startedAt: new Date().toISOString() };
  if (e.branch) entry.branch = e.branch;
  if (e.cwd) entry.cwd = e.cwd;
  if (e.replaces) entry.replaces = e.replaces;
  if (e.host && HOST_ID.test(e.host)) entry.host = e.host;
  writeEntry(trackerDir, entry);
}

/** Record a manager chat's session as started. `scope` is `workspace` or an epic's or milestone's id. */
export function recordManagerStart(trackerDir: string, e: { sessionId: string; scope: string; replaces?: string; host?: string }): void {
  assertSafeSegment(e.scope, 'scope');
  if (e.replaces !== undefined) assertSafeSegment(e.replaces, 'session id');
  const entry: ManagerEntry = { sessionId: e.sessionId, manager: true, scope: e.scope, startedAt: new Date().toISOString() };
  if (e.replaces) entry.replaces = e.replaces;
  if (e.host && HOST_ID.test(e.host)) entry.host = e.host;
  writeEntry(trackerDir, entry);
}

/** Whether a transcript is no longer the `size` bytes that were archived. One that is gone has nothing more to archive. */
export function transcriptChanged(path: string | undefined, size: number | undefined): boolean {
  const now = path === undefined ? undefined : statSync(path, { throwIfNoEntry: false })?.size;
  return now !== undefined && now !== size;
}

/**
 * Record a session's end. An end can come twice: the session host records one and the SessionEnd hook another, or
 * a chat was released while it still ran in a plain terminal. The archive mark stays only while the archive holds
 * the whole transcript, so nothing is archived twice and nothing said after the archive is lost.
 */
export function recordEnd(
  trackerDir: string,
  e: { sessionId: string; transcriptPath?: string; branch?: string; /** By a /clear, which starts another at once. */ cleared?: boolean },
): AnyEntry | undefined {
  const file = entryPath(trackerDir, e.sessionId);
  leave(trackerDir, e.sessionId, e.cleared);
  if (!existsSync(file)) return undefined;
  const cur = readEntry(file);
  if (!cur) return undefined;
  // An ended session never needs you.
  const { needsYou: _waiting, dialog: _dialog, prompt: _prompt, dialogs: _dialogs, ...live } = cur;
  const next: AnyEntry = { ...live, endedAt: new Date().toISOString() };
  if (e.transcriptPath !== undefined) next.transcriptPath = e.transcriptPath;
  if (e.branch !== undefined && !isManager(next)) next.branch = e.branch;
  if (next.archived && transcriptChanged(next.transcriptPath, next.archivedSize)) {
    delete next.archived;
    delete next.archivedSize;
  }
  writeEntry(trackerDir, next);
  return next;
}

/**
 * A resumed session is live again: clear its end, and its archive mark so the longer transcript is archived on the next end.
 * `host` is the host that runs it now and replaces the old one; without a valid one the old host is dropped,
 * since it no longer runs the session.
 */
export function recordResume(trackerDir: string, sessionId: string, host?: string): AnyEntry | undefined {
  const cur = readEntry(entryPath(trackerDir, sessionId));
  if (!cur) return undefined;
  const { endedAt: _ended, failedAt: _failed, archived: _archived, archivedSize: _size, needsYou: _waiting, dialog: _dialog, prompt: _prompt, dialogs: _dialogs, host: _oldHost, ...rest } = cur;
  const next: AnyEntry = host && HOST_ID.test(host) ? { ...rest, host } : rest;
  writeEntry(trackerDir, next);
  return next;
}

/** At most this many dialogs of one turn, and prompts of one run, are kept, the last ones. */
const MAX_DIALOGS = 200;
const MAX_PROMPTS = 50;

export const dialogWaits = (e: AnyEntry): boolean => e.dialogs?.some((d) => d.over === undefined) === true;

/** Who a hook speaks for: a subagent, or the session itself when `agent` is absent. `call` stands for the tool call. */
export type Asker = { agent?: string; call?: string };

/**
 * The entry with the dialogs of `by` over by `at`. A tool that ran ends all of the session's own, and of a subagent only
 * the one for that `call`: it runs several at once, and its other question may still be open while the session has stopped.
 */
function endDialogs(e: AnyEntry, at: string, by: Asker = {}): AnyEntry {
  const ends = (d: NonNullable<AnyEntry['dialogs']>[number]) => d.over === undefined && d.agent === by.agent && (by.call === undefined || by.call === d.call);
  return e.dialogs?.some(ends) ? { ...e, dialogs: e.dialogs.map((d) => (ends(d) ? { ...d, over: at } : d)) } : e;
}

/**
 * The session has stopped and waits for the engineer, since `now`: in a dialog when `waits` is true, at its prompt after
 * its turn when it is false. With 'idle' it waits, in a dialog too when one was open or its turn never ended after the last
 * one. The end of its turn leaves the dialogs of its subagents open. Does nothing when the session has no index entry or the
 * entry is ended. A time already there is kept unless it is later than `now`. Returns whether the file was written.
 */
export function markNeedsYou(trackerDir: string, sessionId: string, now: Date = new Date(), waits: boolean | 'idle' = false): boolean {
  const cur = readEntry(entryPath(trackerDir, sessionId));
  if (!cur || cur.endedAt) return false;
  const at = now.toISOString();
  const needsYou = cur.needsYou !== undefined && cur.needsYou <= at ? cur.needsYou : at;
  const dialog = waits === 'idle' ? cur.dialog === true || (cur.needsYou === undefined && cur.dialogs !== undefined) : waits;
  const next = waits === false ? endDialogs(cur, at) : cur;
  if (needsYou === cur.needsYou && dialog === (cur.dialog === true) && next === cur) return false;
  const { dialog: _dialog, ...rest } = next;
  writeEntry(trackerDir, dialog ? { ...rest, needsYou, dialog: true } : { ...rest, needsYou });
  return true;
}

/** Claude Code is about to show a dialog. Does nothing for a session with no index entry, or an ended one. */
export function markDialog(trackerDir: string, sessionId: string, now: Date = new Date(), by?: Asker): void {
  const cur = readEntry(entryPath(trackerDir, sessionId));
  if (!cur || cur.endedAt) return;
  writeEntry(trackerDir, { ...cur, dialogs: [...(cur.dialogs ?? []), { at: now.toISOString(), ...(by?.agent ? by : {}) }].slice(-MAX_DIALOGS) });
}

/**
 * The session works again: a tool of `by` ran. It still waits while a dialog of another agent is open. Does nothing when
 * the session has no index entry or the entry is ended. The file is not rewritten when there is nothing to change:
 * PostToolUse calls this on every tool. Returns whether it was written.
 */
export function clearNeedsYou(trackerDir: string, sessionId: string, now: Date = new Date(), by?: Asker): boolean {
  const cur = readEntry(entryPath(trackerDir, sessionId));
  if (!cur || cur.endedAt) return false;
  const next = endDialogs(cur, now.toISOString(), by);
  const waits = next.dialogs?.some((d) => d.over === undefined && d.agent !== by?.agent) || (cur.needsYou === undefined && cur.dialog === undefined);
  if (waits && next === cur) return false;
  const { needsYou: _waiting, dialog: _dialog, ...works } = next;
  writeEntry(trackerDir, waits ? next : works);
  return true;
}

/** A subagent has ended, and its dialogs with it. What waits for the engineer because of one no longer does. */
export function endAgent(trackerDir: string, sessionId: string, agent: string, now: Date = new Date()): void {
  const cur = readEntry(entryPath(trackerDir, sessionId));
  if (!cur || cur.endedAt) return;
  const next = endDialogs(cur, now.toISOString(), { agent });
  if (next === cur) return;
  const { needsYou: _waiting, dialog, ...works } = next;
  writeEntry(trackerDir, dialog && !dialogWaits(next) ? works : next);
}

/** A prompt was sent: the session works again. A dialog of a subagent stays open. Does nothing for one with no index entry, or an ended one. */
export function markPrompt(trackerDir: string, sessionId: string, now: Date = new Date()): void {
  const cur = readEntry(entryPath(trackerDir, sessionId));
  if (!cur || cur.endedAt) return;
  const { needsYou, dialog: _dialog, prompt, dialogs, ...rest } = cur;
  const open = dialogs?.filter((d) => d.agent !== undefined && d.over === undefined) ?? [];
  const sent = [...(prompt?.sent ?? []), ...(prompt ? [prompt.at] : [])].slice(-MAX_PROMPTS);
  // The first prompt of a run finds nothing typed before it, whatever the marks say.
  writeEntry(trackerDir, { ...rest, ...(open.length > 0 ? { dialogs: open } : {}), prompt: { at: now.toISOString(), empty: prompt === undefined || needsYou !== undefined, ...(sent.length > 0 ? { sent } : {}) } });
}

/**
 * Record the end of the session a cockpit terminal ran, when the SessionEnd hook could not (a kill ends the
 * hook too). The terminal names its session: the resumed one, or the id it gave a new one. That entry of the
 * bead (or, with `chat`, of the manager chat with that scope) is ended, and so is each one that replaces it
 * through `replaces` links (a /clear in the terminal starts a new session), every branch of them. A successor counts only if it started at or after
 * the terminal: an older one ran elsewhere (a desktop /clear before the terminal resumed its session).
 * Nothing else is ended; an entry that already has an end keeps it. `transcriptOf` gives each ended entry its
 * transcript path. With `failed` the last session of the chain, the one that ran, says so, whoever recorded its end:
 * not one that ended before the terminal started, whose resume was refused.
 * Returns the entries ended.
 */
export function endTerminalSession(
  trackerDir: string,
  t: { beadId: string; chat?: string; sessionId: string; startedAt: string; failed?: true },
  transcriptOf: (sessionId: string) => string | undefined = () => undefined,
): AnyEntry[] {
  const all: AnyEntry[] = t.chat === undefined ? sessionsFor(trackerDir, t.beadId) : managerSessions(trackerDir, t.chat);
  const root = all.find((x) => x.sessionId === t.sessionId);
  const chain: AnyEntry[] = root ? [root] : [];
  const seen = new Set(chain.map((e) => e.sessionId));
  for (let i = 0; i < chain.length; i++) {
    const id = chain[i]!.sessionId;
    for (const e of all) {
      if (e.replaces !== id || seen.has(e.sessionId) || e.startedAt < t.startedAt) continue;
      seen.add(e.sessionId);
      chain.push(e);
    }
  }
  const out: AnyEntry[] = [];
  for (const e of chain) {
    if (e.endedAt) continue;
    const ended = recordEnd(trackerDir, { sessionId: e.sessionId, transcriptPath: transcriptOf(e.sessionId) });
    if (ended) out.push(ended);
  }
  const last = t.failed && chain.length > 0 ? entryFor(trackerDir, chain.sort(oldestFirst).at(-1)!.sessionId) : undefined;
  if (last?.endedAt && last.endedAt >= t.startedAt) writeEntry(trackerDir, { ...last, failedAt: new Date().toISOString() });
  return out;
}

/** The bead sessions that failed, but for those of a bead where another session has started since. */
export function failedSessions(trackerDir: string): { sessionId: string; beadId: string; failedAt: string }[] {
  const all = allEntries(trackerDir);
  return all.flatMap(({ sessionId, beadId, failedAt }) =>
    failedAt === undefined || all.some((e) => e.beadId === beadId && e.startedAt > failedAt) ? [] : [{ sessionId, beadId, failedAt }],
  );
}

/** The session's entry, whatever it works on. */
export function entryFor(trackerDir: string, sessionId: string): AnyEntry | undefined {
  return readEntry(entryPath(trackerDir, sessionId));
}

/** The bead the session works; undefined for a manager chat's session, which works none. */
export function beadForSession(trackerDir: string, sessionId: string): string | undefined {
  const e = entryFor(trackerDir, sessionId);
  return e && !isManager(e) ? e.beadId : undefined;
}

/** The session's entry when it is a manager chat's. */
export function managerFor(trackerDir: string, sessionId: string): ManagerEntry | undefined {
  const e = entryFor(trackerDir, sessionId);
  return e && isManager(e) ? e : undefined;
}

/** Every session of a manager chat, released ones too, oldest first; without a scope, of every chat. */
export function managerSessions(trackerDir: string, scope?: string): ManagerEntry[] {
  return everyEntry(trackerDir)
    .filter(isManager)
    .filter((e) => scope === undefined || e.scope === scope)
    .sort(oldestFirst);
}

/** Bead sessions that have started but not ended, oldest first. */
export function liveSessions(trackerDir: string): SessionEntry[] {
  return allEntries(trackerDir).filter((e) => !e.endedAt).sort(oldestFirst);
}

/** Whether a live session of the bead shows a Claude Code dialog, so a line typed into its terminal would answer it. */
export function dialogOpen(trackerDir: string, beadId: string): boolean {
  return liveSessions(trackerDir).some((e) => e.beadId === beadId && e.dialog === true);
}

/** Every indexed session of one bead (live, ended or archived), oldest first. */
export function sessionsFor(trackerDir: string, beadId: string): SessionEntry[] {
  return beadSessions(trackerDir).filter((e) => e.beadId === beadId);
}

/** Every bead's sessions, oldest first. */
export function beadSessions(trackerDir: string): SessionEntry[] {
  return allEntries(trackerDir).sort(oldestFirst);
}

/** Ended sessions with no archived transcript yet, manager chats' too. */
export function pendingArchives(trackerDir: string): AnyEntry[] {
  return everyEntry(trackerDir).filter((e) => e.endedAt && !e.archived).sort((a, b) => a.endedAt!.localeCompare(b.endedAt!));
}

/** The worktree a bead's session began in, or undefined: it began in the repo folder, or is not known. */
export function beganIn(trackerDir: string, sessionId: string): string | undefined {
  const e = entryFor(trackerDir, sessionId);
  return e && !isManager(e) ? e.cwd : undefined;
}

/** When the entry was last written: every turn moves the needs-you mark, so this is when the session was last heard of. */
export function lastHeard(trackerDir: string, sessionId: string): number | undefined {
  return statSync(entryPath(trackerDir, sessionId), { throwIfNoEntry: false })?.mtimeMs;
}
