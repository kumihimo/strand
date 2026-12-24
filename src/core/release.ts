import type { Ctx } from '../cli/ctx.ts';
import { archiveTranscript, findTranscript } from './archive.ts';
import { ActionError, noBead } from './bead-rules.ts';
import { unbindBead } from './binding.ts';
import type { ArtefactsVcs } from './config.ts';
import { planApprovedAt } from './facts.ts';
import { managerFor, managerSessions, recordEnd, writeEntry, type ManagerEntry } from './sessions.ts';
import { loadSnapshot } from './snapshot.ts';

/**
 * Give a Specify bead back to Backlog: status `open`, and no session bound to it any more.
 * Specify is `in_progress` with no `plan-approved` note. A live terminal must be stopped first.
 * Sessions that were bound hear about it from their hooks on the next prompt (no bead is bound).
 * Only the bead and the state that belongs to it are cleared: `none`, `epic`, `appTitle` and the rest stay.
 * The status is written first. Each unbind stands alone: one that fails does not stop the others, and
 * nothing is thrown for it (the release has happened). The counts say how many worked.
 */
export async function releaseClaim(
  ctx: Pick<Ctx, 'beads' | 'config'>,
  id: string,
  o: { hasLiveTerminal: boolean },
): Promise<{ unbound: number; failed: number }> {
  const b = (await loadSnapshot(ctx.beads)).beads.get(id);
  if (!b) throw new ActionError('not-found', noBead(id));
  if (b.status !== 'in_progress' || planApprovedAt(b.notes) !== undefined) throw new ActionError('refused', `Bead ${id} is not in Specify any more, so there is nothing to release.`);
  if (o.hasLiveTerminal) throw new ActionError('refused', `Bead ${id} has a live session. Stop it first.`);
  await ctx.beads.setStatus(id, 'open');
  return unbindBead(ctx.config.trackerDir, id);
}

/**
 * Release a manager chat: its sessions are no longer offered to resume, so the next start is a new conversation.
 * Every one is marked first, then its transcript is archived under `artefacts/<scope>/sessions/`. The caller has
 * checked that no terminal of the chat is live. A transcript that cannot be archived now is counted, not thrown:
 * the session is released, and `strand archive` tries it again.
 */
export async function releaseChat(trackerDir: string, scope: string, o: { vcs: ArtefactsVcs; env: NodeJS.ProcessEnv }): Promise<{ released: number; failed: number }> {
  const entries = managerSessions(trackerDir, scope).filter((e) => !e.released);
  for (const e of entries) {
    // One left without an end (its terminal died) ends here, so it is archived too.
    const cur = (e.endedAt ? e : recordEnd(trackerDir, { sessionId: e.sessionId })) as ManagerEntry;
    writeEntry(trackerDir, { ...cur, transcriptPath: cur.transcriptPath ?? findTranscript(o.env, e.sessionId), released: true });
  }
  let failed = 0;
  for (const { sessionId } of entries) {
    const e = managerFor(trackerDir, sessionId);
    if (!e || e.archived) continue;
    try {
      await archiveTranscript(trackerDir, e, { vcs: o.vcs });
    } catch (err) {
      failed++;
      console.error(`strand: archive ${sessionId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { released: entries.length, failed };
}
