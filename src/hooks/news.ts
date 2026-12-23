// News of the pull request a session works on (ADR 0057). The app asks the forge and writes the news down; a hook only
// reads that file and never calls the forge. What it says is what the app would type: Strand's own words.
import { newsLine } from '../core/news.ts';
import { allNews, takeNews, toldNews, worksOn, type Taken } from '../core/news-store.ts';
import { entryFor, isManager, liveSessions } from '../core/sessions.ts';
import { logError } from './common.ts';
import type { HookDeps, HookResult } from './common.ts';

/**
 * The result with the news that is ready for this session's bead, each piece told once. A session on an epic is told
 * about its beads too, unless one has a live session of its own. The files go when the hook has written its answer.
 * Never throws.
 */
export function withNews(result: HookResult, deps: Pick<HookDeps, 'trackerDir' | 'prNews' | 'now'>, sessionId: string, event: string): HookResult {
  const lines: string[] = [];
  const all: Taken[] = [];
  try {
    if (deps.prNews === 'off') return result;
    const dir = deps.trackerDir;
    const e = entryFor(dir, sessionId);
    if (e && isManager(e)) return result;
    const mine = worksOn(dir, { sessionId, beadId: e?.beadId });
    if (mine.bead === undefined) return result;
    const others = () => liveSessions(dir).filter((x) => x.sessionId !== sessionId);
    for (const [bead, news] of allNews(dir)) {
      if (bead !== mine.bead && (news.parent !== (mine.epic ?? mine.bead) || others().some((x) => worksOn(dir, x).bead === bead))) continue;
      if (newsLine(news) === undefined) continue;
      const taken = takeNews(dir, bead, deps.now().getTime());
      if (!taken) continue;
      all.push(taken);
      lines.push(newsLine(taken.news) ?? '');
    }
  } catch (e) {
    logError(event, 'news of the pull request', e);
  }
  if (all.length === 0) return result;
  const told = () => {
    for (const t of all) {
      try {
        toldNews(t);
      } catch (e) {
        logError(event, 'news of the pull request', e); // It is told again.
      }
    }
  };
  return { ...result, additionalContext: [result.additionalContext, ...lines].filter(Boolean).join('\n\n'), told };
}
