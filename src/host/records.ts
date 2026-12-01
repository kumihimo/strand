import { archiveTranscript, findTranscript } from '../core/archive.ts';
import type { ArtefactsVcs } from '../core/config.ts';
import { endTerminalSession, type SessionEntry } from '../core/sessions.ts';
import type { EndedTerminal } from './terminals.ts';

/** What the end-and-archive rule needs. */
export type RecordsOptions = {
  trackerDir: string;
  artefactsVcs: ArtefactsVcs;
  /** Where `findTranscript` looks for Claude's transcripts. */
  env: NodeJS.ProcessEnv;
  /** Adds a bead comment. */
  comment: (beadId: string, text: string) => Promise<void>;
  warn: (message: string) => void;
};

/**
 * The rule for a terminal that ends: when it ends, its session (and each /clear successor) is
 * ended in the index at once with its transcript path; when its process has exited, the transcripts
 * are archived, but only with `artefactsVcs: none` (otherwise `strand archive` does it).
 * `settle(ms)` waits, at most `ms`, for stopped terminals to exit and for archives in flight. After
 * it no archive starts: a terminal that exits later keeps its path and stays unarchived.
 */
export function createRecords(o: RecordsOptions): {
  onEnded: (t: EndedTerminal) => void;
  onExited: (t: EndedTerminal) => void;
  settle: (ms: number) => Promise<void>;
} {
  const pending = new Set<Promise<void>>();
  /** Terminals whose sessions are ended but whose process has not exited yet, by session id, with what to archive. */
  const waiting = new Map<string, { entries: SessionEntry[]; exited: () => void; done: Promise<void> }>();
  let closed = false;
  const archive = (e: SessionEntry) => {
    if (closed || !e.transcriptPath || o.artefactsVcs !== 'none') return;
    const p = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => archiveTranscript(o.trackerDir, e, { vcs: 'none', comment: o.comment }))
      .then(
        () => undefined,
        (err: unknown) => o.warn(`archive ${e.sessionId} failed: ${err instanceof Error ? err.message : String(err)}`),
      )
      .finally(() => pending.delete(p));
    pending.add(p);
  };
  const onEnded = (t: EndedTerminal) => {
    const entries = endTerminalSession(o.trackerDir, t, (sid) => findTranscript(o.env, sid));
    let exited = () => {};
    const done = new Promise<void>((resolve) => (exited = resolve));
    waiting.set(t.sessionId, { entries, exited, done });
  };
  const onExited = (t: EndedTerminal) => {
    const w = waiting.get(t.sessionId);
    if (!w) return;
    waiting.delete(t.sessionId);
    for (const e of w.entries) archive(e);
    w.exited();
  };
  const settle = async (ms: number) => {
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref();
    });
    const work = (async () => {
      await Promise.allSettled([...waiting.values()].map((w) => w.done));
      await Promise.allSettled([...pending]);
    })();
    await Promise.race([work, limit]);
    clearTimeout(timer);
    closed = true;
  };
  return { onEnded, onExited, settle };
}
