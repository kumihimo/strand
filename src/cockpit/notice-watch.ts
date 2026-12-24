// Looks for what the engineer would want to know with the cockpit closed, and tells it on the desktop (ADR 0059). It runs
// while the app does, in the tray too, at the same moments as the pull request news, so both read one snapshot of the Model.
import { SWITCH_OF, eventsOf, forgeWord, noticeOf, type Notice, type NoticeEvent, type NoticeFacts } from '../core/notices.ts';
import { claim, isUnanswered, looked, prune, sentBack, setLooked, setUnanswered, specHash } from '../core/notice-store.ts';
import type { Config } from '../core/config.ts';
import type { ListedBead } from '../core/bd.ts';
import { runFiles } from '../core/review-store.ts';
import { failedSessions } from '../core/sessions.ts';
import { oneLine } from '../host/terminal-api.ts';
import { FIRST_MS, WATCH_MS } from './news-watch.ts';

/** What the Model's snapshot has for this. */
export type NoticeSnapshot = { cards: NoticeFacts['cards']; pulls: NoticeFacts['pulls']; asked: NoticeFacts['asked']; beads: ReadonlyMap<string, ListedBead> };

/** The desktop, as main gives it. */
export type Desktop = {
  /** The bead in view in a focused window. */
  inView: () => Promise<string | undefined>;
  show: (n: Notice) => void;
};

export type NoticeWatchDeps = Desktop & {
  config: Pick<Config, 'trackerDir' | 'notifyApproval' | 'notifyFailed' | 'notifyReview'>;
  snapshot: () => Promise<NoticeSnapshot>;
  /** Settles a session host that died, whose sessions then count as failed. */
  settleHost?: () => Promise<unknown>;
  warn?: (line: string) => void;
  platform?: NodeJS.Platform;
};

const SWITCHES = [...new Set(Object.values(SWITCH_OF))];

export class NoticeWatch {
  readonly #d: NoticeWatchDeps;
  #timer?: NodeJS.Timeout;
  #first?: NodeJS.Timeout;
  #running?: Promise<void>;
  #stopped = false;
  #warned = '';

  constructor(d: NoticeWatchDeps) {
    this.#d = d;
  }

  start(): void {
    this.#timer = setInterval(() => void this.tick(), WATCH_MS);
    this.#timer.unref();
    this.#first = setTimeout(() => void this.tick(), FIRST_MS);
    this.#first.unref();
  }

  stop(): void {
    this.#stopped = true;
    clearInterval(this.#timer);
    clearTimeout(this.#first);
  }

  /** One look at everything. Never rejects. The same trouble is said once, and again when it comes back. */
  tick(): Promise<void> {
    this.#running ??= this.#look()
      .then(
        () => void (this.#warned = ''),
        (e) => {
          const what = oneLine(e);
          if (what !== this.#warned) this.#d.warn?.(`strand: notifications: ${what}`);
          this.#warned = what;
        },
      )
      .finally(() => (this.#running = undefined));
    return this.#running;
  }

  async #look(): Promise<void> {
    const { config } = this.#d;
    const { trackerDir } = config;
    if (this.#stopped) return;
    const off = SWITCHES.filter((k) => config[k] === 'off');
    // What happens from here on is no news when one is turned on again.
    for (const k of off) setLooked(trackerDir, k, false);
    if (off.length === SWITCHES.length) return;
    await this.#d.settleHost?.();
    const s = await this.#d.snapshot();
    const facts: NoticeFacts = {
      ...s,
      sessions: failedSessions(trackerDir),
      reviews: runFiles(trackerDir),
      refused: sentBack(trackerDir),
      specOf: (id) => specHash(s.beads.get(id) ?? {}),
    };
    const seen = await this.#d.inView();
    if (this.#stopped) return;
    const silent = (what: NoticeEvent['what']) => !looked(trackerDir, SWITCH_OF[what]);
    // Taken before they are shown, all of them: one that is off, in view or cannot be shown is not told later.
    const fresh = eventsOf(facts).filter((e) => claim(trackerDir, e));
    const tell = fresh.filter((e) => !silent(e.what) && !e.closed && e.id !== seen && !(e.forge && isUnanswered(trackerDir, e.id, e.what as 'ci' | 'review')));
    // What a forge would have said in a silent look is no news when it says it later, nor is what was told without one.
    const without = new Set(fresh.filter((e) => e.forge === false).map((e) => e.id));
    for (const w of forgeWord(facts)) {
      if (w.answered) setUnanswered(trackerDir, w.id, w.what, false);
      else if (silent(w.what) || (w.what === 'review' && without.has(w.id))) setUnanswered(trackerDir, w.id, w.what, true);
    }
    prune(trackerDir, s.beads);
    for (const k of SWITCHES) if (!off.includes(k)) setLooked(trackerDir, k, true);
    if (tell.length > 0) this.#d.show(noticeOf(tell, this.#d.platform ?? process.platform));
  }
}
