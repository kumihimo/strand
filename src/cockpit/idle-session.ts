// Which session works on a bead and whether a line can be typed into it now, for what the app tells a session on its own
// (ADR 0057) and what the engineer sends it (ADR 0058). Never into a dialog, into text the engineer types, or into work.
import { worksOn } from '../core/news-store.ts';
import { passed } from '../core/news.ts';
import { dialogWaits, entryFor, liveSessions, type AnyEntry, type SessionEntry } from '../core/sessions.ts';
import type { CockpitTerminals } from '../host/client.ts';
import { BUSY, DIALOG } from '../host/idle.ts';
import type { IdleRequest } from '../host/terminal-api.ts';

/** The mark that Claude waits must be this old: Claude Code still draws its last answer. */
const SETTLED_MS = 5_000;

/** The bead's live sessions, newest first; else those on its epic. A manager chat works no bead. */
export function sessionsOn(trackerDir: string, id: string, parent: string | undefined): SessionEntry[] {
  const live = liveSessions(trackerDir).reverse().map((e) => ({ e, ...worksOn(trackerDir, e) }));
  const own = live.filter((x) => x.bead === id);
  return (own.length > 0 ? own : live.filter((x) => parent !== undefined && (x.bead === parent || x.epic === parent))).map((x) => x.e);
}

/**
 * The session and those it took over from by a /clear. A terminal is known by the session it began with, which is any of
 * them: a session that was resumed began its own. The host finds the one that runs it.
 */
function chainOf(trackerDir: string, e: SessionEntry): IdleRequest['sessions'] {
  const chain: IdleRequest['sessions'] = [{ sessionId: e.sessionId }];
  const seen = new Set([e.sessionId]);
  for (let x: AnyEntry | undefined = e; x?.replaces !== undefined && !seen.has(x.replaces); x = entryFor(trackerDir, x.replaces)) {
    seen.add(x.replaces);
    const before = Date.parse(x.startedAt);
    chain.push({ sessionId: x.replaces, ...(Number.isFinite(before) ? { before } : {}) });
  }
  return chain;
}

/** `now`: a line can be typed, with `ask` and its text. `idle`: not before its work or a `dialog` is over. `prompt`: only the engineer's own prompt can change it. */
export type Way = { way: 'now' | 'idle' | 'prompt'; dialog?: true; ask?: IdleRequest };

/** What stands between a session and a typed line. */
export async function wayTo(e: SessionEntry, ids: string[], d: { trackerDir: string; terminals: Pick<CockpitTerminals, 'typeIdle'>; now: number }): Promise<Way> {
  // Not run by the session host, or with text queued.
  if (!e.host || e.prompt?.empty === false) return { way: 'prompt' };
  const ask: IdleRequest = {
    sessions: chainOf(d.trackerDir, e),
    beadIds: ids,
    ...(e.prompt ? { prompts: [...(e.prompt.sent ?? []), e.prompt.at].map((t) => Date.parse(t)) } : {}),
    // One that is not over is only looked at: nothing is typed then.
    ...(e.dialogs ? { dialogs: e.dialogs.map((x) => ({ at: Date.parse(x.at), over: x.over === undefined ? d.now : Date.parse(x.over) })) } : {}),
  };
  const why = await d.terminals.typeIdle(ask);
  if (why === DIALOG) return { way: 'idle', dialog: true };
  if (why === BUSY) return { way: 'idle' };
  if (why !== undefined) return { way: 'prompt' };
  if (e.needsYou === undefined) return { way: 'idle' };
  // Nothing on screen, and no hook told that the dialog is over: Esc ended the turn.
  if (e.dialog || dialogWaits(e)) return { way: 'prompt' };
  return passed(Date.parse(e.needsYou), SETTLED_MS, d.now) ? { way: 'now', ask } : { way: 'idle' };
}
