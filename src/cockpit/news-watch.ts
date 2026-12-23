// Watches the pull requests of the beads and tells a session when CI fails or somebody comments (ADR 0057). It only
// runs while the app does. The Model asks the forge, news-store.ts keeps what waits, and a line is typed only into a
// terminal whose session is idle. A session outside Strand's terminals, and the next session, are told by the hooks.
import type { Config } from '../core/config.ts';
import { beadIdsIn } from '../core/facts.ts';
import type { Checks, Forge } from '../core/forge.ts';
import type { PullInfo } from '../core/gitea.ts';
import { beadLike, checkNames, newsLine, newsReady, passed, pullLink, pullNumber, type News } from '../core/news.ts';
import { addNews, allNews, beadsWithNews, changeNews, forgetNews, readNews, readSeen, recoverNews, returnNews, takeNews, toldNews, worksOn, writeSeen, type Seen } from '../core/news-store.ts';
import { dialogWaits, entryFor, liveSessions, type AnyEntry, type SessionEntry } from '../core/sessions.ts';
import { BUSY, DIALOG } from '../host/idle.ts';
import { oneLine, type IdleRequest } from '../host/terminal-api.ts';
import type { CockpitTerminals } from '../host/client.ts';
import type { ForgeAnswers } from './forge-answers.ts';

export const WATCH_MS = 30_000;
/** The first look, soon after the app started: something may have happened while it was closed. */
const FIRST_MS = 5_000;
/** Between two messages with nothing but comments to one bead. */
const GAP_MS = 5 * 60_000;
/**
 * Messages to one session with no prompt of the engineer between them, so that nobody else keeps it busy for ever: those
 * with only comments, and those with failed CI. A session that pushes a fix that fails again gets one of these each time.
 * After the last one the news shows on the bead only.
 */
const COMMENTS_IN_A_ROW = 5;
const CI_IN_A_ROW = 10;
/** A prompt this soon after a message is the message itself. */
const OWN_PROMPT_MS = 60_000;
/** The mark that Claude waits must be this old: Claude Code still draws its last answer. */
const SETTLED_MS = 5_000;
/** What is remembered of one pull request beside the comments that stand there: those that do not any more, and commits. */
const MAX_GONE = 5_000;
const MAX_COMMITS = 50;

/** A bead with an open pull request, the one its label names, as the last refresh of the Model found it. */
export type WatchedPull = { id: string; parent?: string; forge: Forge; owner: string; repo: string; pull: PullInfo; /** Absent when they cannot be read. */ checks?: Checks; /** From before the forge stopped answering. */ old?: true };
/** What one refresh knows: the open ones, the beads whose pull request is closed, and those that are closed or gone themselves. */
export type WatchedPulls = { open: WatchedPull[]; over: (id: string) => boolean; gone: (id: string) => boolean; prefixes: readonly string[]; ids: ReadonlySet<string> };

export type NewsWatchDeps = {
  config: Pick<Config, 'trackerDir' | 'prNews' | 'giteaUrl'>;
  pulls: () => Promise<WatchedPulls>;
  answers: Pick<ForgeAnswers, 'remarks' | 'remarksLost' | 'me'>;
  terminals: Pick<CockpitTerminals, 'typeIdle'>;
  /** The news on disk changed. */
  onChange?: () => void;
  warn?: (line: string) => void;
  now?: () => number;
};

export class NewsWatch {
  readonly #d: NewsWatchDeps;
  readonly #now: () => number;
  /** When a bead was last told of comments. */
  readonly #toldAt = new Map<string, number>();
  readonly #row = new Map<string, { comments: number; ci: number; at: number }>();
  readonly #withPrompt = new Set<string>();
  #timer?: NodeJS.Timeout;
  #first?: NodeJS.Timeout;
  #running?: Promise<void>;
  #stopped = false;
  #warned = '';
  /** Something went wrong in this look. */
  #trouble = false;
  #lookedAt = 0;
  #looks = 0;
  /** The news was turned off until now: what stands there is not news. */
  #wasOff = false;

  constructor(d: NewsWatchDeps) {
    this.#d = d;
    this.#now = d.now ?? Date.now;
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

  /** One look at everything. A look that finds the last one still going is that one. Never rejects. */
  tick(): Promise<void> {
    this.#running ??= this.#look()
      .catch((e) => this.#warn(oneLine(e)))
      .finally(() => {
        this.#running = undefined;
      });
    return this.#running;
  }

  /** The same trouble is said once, not every half minute, and again when it comes back. */
  #warn(what: string): void {
    this.#trouble = true;
    if (what !== this.#warned) this.#d.warn?.(`strand: pull request news: ${what}`);
    this.#warned = what;
  }

  async #look(): Promise<void> {
    const { config } = this.#d;
    if (this.#stopped) return;
    if (config.prNews === 'off') {
      for (const id of beadsWithNews(config.trackerDir)) forgetNews(config.trackerDir, id, true);
      this.#wasOff = true;
      return;
    }
    this.#trouble = false;
    const now = this.#now();
    if (now < this.#lookedAt) {
      // The clock was set back: times from before say nothing.
      this.#toldAt.clear();
      this.#row.clear();
    }
    this.#lookedAt = now;
    await this.#try(async () => recoverNews(config.trackerDir, now));
    const all = await this.#d.pulls();
    for (const id of beadsWithNews(config.trackerDir)) {
      // A pull request that is opened again does not tell the same things again.
      if (all.gone(id)) forgetNews(config.trackerDir, id, true);
      else if (all.over(id)) forgetNews(config.trackerDir, id);
    }
    const latest = new Set<string>();
    // Each look starts at another one, so a slow one does not always go before the same others.
    const first = this.#looks++ % (all.open.length || 1);
    for (const p of [...all.open.slice(first), ...all.open.slice(0, first)]) {
      if (this.#stopped) return;
      await this.#try(() => this.#observe(p, all));
      if (p.checks && !p.old) latest.add(p.id);
    }
    this.#wasOff = false;
    // What waits is told also while the forge does not answer.
    for (const [id, news] of allNews(config.trackerDir)) {
      if (this.#stopped) return;
      await this.#try(() => this.#tell(id, news.parent, latest.has(id)));
    }
    if (!this.#trouble) this.#warned = '';
    this.#d.onChange?.();
  }

  /** The trouble with one bead does not hold back the others. */
  async #try(f: () => Promise<void>): Promise<void> {
    try {
      await f();
    } catch (e) {
      this.#warn(oneLine(e));
    }
  }

  /** Write down what is new on one pull request. */
  async #observe(p: WatchedPull, all: WatchedPulls): Promise<void> {
    const { trackerDir, giteaUrl } = this.#d.config;
    const pull = `${p.owner}/${p.repo}#${p.pull.number}`;
    if (pullNumber(pull) === undefined) return;
    let seen = readSeen(trackerDir, p.id);
    if (seen && seen.pull !== pull) {
      forgetNews(trackerDir, p.id, true);
      seen = undefined;
    }
    const link = pullLink(p.forge.name, giteaUrl, p, p.pull.number);
    const base: News = {
      pull,
      ...(p.parent ? { parent: p.parent } : {}),
      // A repo can have a name like a bead's: the ids stay out of what is typed.
      ...(link && beadIdsIn(link, all.prefixes, all.ids).length === 0 ? { link } : {}),
    };
    const next: Seen = { pull, commits: [...(seen?.commits ?? [])], ...(seen?.remarks ? { remarks: seen.remarks } : {}) };
    const now = new Date(this.#now()).toISOString();
    if (this.#wasOff && !seen && p.checks?.state === 'failure') next.commits.push(p.pull.headSha);
    if (p.checks) this.#checks(p, p.checks, base, next, now, beadLike(all.prefixes));
    let read = false;
    try {
      const list = await this.#d.answers.remarks(p.forge, p, p.pull);
      if (list) {
        read = true;
        const known = new Set(next.remarks);
        const fresh = list.filter((r) => !known.has(r.key));
        // The first look at a pull request that was there before: what stands on it is no news.
        if (next.remarks && fresh.length > 0) {
          const me = ((await this.#d.answers.me(p.forge)) ?? p.pull.author)?.toLowerCase();
          const keys = fresh.filter((r) => me === undefined || r.by?.toLowerCase() !== me).map((r) => r.key);
          if (keys.length > 0) addNews(trackerDir, p.id, { ...base, remarks: { keys, since: now, last: now } });
        }
        // All that stand there now stay, whatever their number, or they would be new again.
        const listed = new Set(list.map((r) => r.key));
        next.remarks = [...[...known].filter((k) => !listed.has(k)).slice(-MAX_GONE), ...listed];
      }
    } catch (e) {
      // The checks are news without the comments, which are read again when they could not be written down.
      if (read) this.#d.answers.remarksLost(p.forge, p, p.pull);
      this.#warn(oneLine(e));
    }
    try {
      if (JSON.stringify(next) !== JSON.stringify(seen)) writeSeen(trackerDir, p.id, next);
    } catch (e) {
      if (read) this.#d.answers.remarksLost(p.forge, p, p.pull);
      throw e;
    }
  }

  /** A commit's failed CI is news once. News of it that waits follows what the checks say now. */
  #checks(p: WatchedPull, said: Checks, base: News, next: Seen, now: string, isBead: (text: string) => boolean): void {
    const { trackerDir } = this.#d.config;
    const sha = p.pull.headSha;
    const waiting = readNews(trackerDir, p.id)?.checks;
    const failed = said.state === 'failure';
    const same = waiting?.sha === sha;
    if (waiting && !(failed && same)) {
      // Another commit, or not failed any more, before anybody was told: it was no news.
      changeNews(trackerDir, p.id, (news) => {
        if (!news?.checks) return news;
        const { checks: gone, ...rest } = news;
        next.commits = next.commits.filter((c) => c !== gone.sha);
        return rest.remarks ? rest : undefined;
      });
    }
    if (!failed) return;
    const checks = { sha, ...checkNames(said.failed, isBead), since: waiting && same ? waiting.since : now, done: said.done };
    // Nothing there any more: a hook told it just now.
    if (same && JSON.stringify(checks) !== JSON.stringify(waiting)) changeNews(trackerDir, p.id, (news) => news && { ...news, checks });
    if (next.commits.includes(sha)) return;
    // It can wait already: the app ended before the commit was written down.
    if (!same) addNews(trackerDir, p.id, { ...base, checks });
    next.commits = [...next.commits, sha].slice(-MAX_COMMITS);
  }

  /** The bead's live sessions, newest first; else those on its epic. A manager chat works no bead. */
  #sessions(id: string, parent: string | undefined): SessionEntry[] {
    const { trackerDir } = this.#d.config;
    const live = liveSessions(trackerDir).reverse().map((e) => ({ e, ...worksOn(trackerDir, e) }));
    const own = live.filter((x) => x.bead === id);
    return (own.length > 0 ? own : live.filter((x) => parent !== undefined && (x.bead === parent || x.epic === parent))).map((x) => x.e);
  }

  /**
   * The session and those it took over from by a /clear. A terminal is known by the session it began with, which is any of
   * them: a session that was resumed began its own. The host finds the one that runs it.
   */
  #chain(e: SessionEntry): IdleRequest['sessions'] {
    const chain: IdleRequest['sessions'] = [{ sessionId: e.sessionId }];
    const seen = new Set([e.sessionId]);
    for (let x: AnyEntry | undefined = e; x?.replaces !== undefined && !seen.has(x.replaces); x = entryFor(this.#d.config.trackerDir, x.replaces)) {
      seen.add(x.replaces);
      const before = Date.parse(x.startedAt);
      chain.push({ sessionId: x.replaces, ...(Number.isFinite(before) ? { before } : {}) });
    }
    return chain;
  }

  /** Whether the news of a bead comes only with the engineer's next prompt, by the last look: nothing can be typed before it. */
  withPrompt(id: string): boolean {
    return this.#withPrompt.has(id);
  }

  /** What stands between a session and a typed line: nothing now, its work or a dialog, or something only a prompt takes away. */
  async #way(e: SessionEntry, ids: string[], full: boolean, now: number): Promise<{ way: 'now' | 'idle' | 'prompt'; ask?: IdleRequest }> {
    // Not run by the session host, told often enough, or with text queued.
    if (!e.host || full || e.prompt?.empty === false) return { way: 'prompt' };
    const ask: IdleRequest = {
      sessions: this.#chain(e),
      beadIds: ids,
      ...(e.prompt ? { prompts: [...(e.prompt.sent ?? []), e.prompt.at].map((t) => Date.parse(t)) } : {}),
      // One that is not over is only looked at: nothing is typed then.
      ...(e.dialogs ? { dialogs: e.dialogs.map((d) => ({ at: Date.parse(d.at), over: d.over === undefined ? now : Date.parse(d.over) })) } : {}),
    };
    const why = await this.#d.terminals.typeIdle(ask);
    if (why === BUSY || why === DIALOG) return { way: 'idle' };
    if (why !== undefined) return { way: 'prompt' };
    if (e.needsYou === undefined) return { way: 'idle' };
    // Nothing on screen, and no hook told that the dialog is over: Esc ended the turn.
    if (e.dialog || dialogWaits(e)) return { way: 'prompt' };
    return passed(Date.parse(e.needsYou), SETTLED_MS, now) ? { way: 'now', ask } : { way: 'idle' };
  }

  /** Type the news of a bead into its session, when all of it is ready and the session is idle. */
  async #tell(id: string, parent: string | undefined, latest: boolean): Promise<void> {
    const { trackerDir } = this.#d.config;
    const now = this.#now();
    const waiting = readNews(trackerDir, id);
    this.#withPrompt.delete(id);
    if (!waiting || newsLine(waiting) === undefined) return;
    const ready = newsReady(waiting, now) && (waiting.checks !== undefined || now - (this.#toldAt.get(id) ?? -Infinity) >= GAP_MS);
    let hope = false;
    for (const e of this.#sessions(id, parent)) {
      const promptAt = e.prompt && Date.parse(e.prompt.at);
      const last = this.#row.get(e.sessionId);
      const engineer = last !== undefined && promptAt !== undefined && promptAt > last.at + OWN_PROMPT_MS;
      const row = last && !engineer ? last : { comments: 0, ci: 0, at: now };
      const full = waiting.checks ? row.ci >= CI_IN_A_ROW : row.comments >= COMMENTS_IN_A_ROW;
      // Asked first, so the news is out of its file only for the typing itself.
      const { way, ask } = await this.#way(e, parent === undefined ? [id] : [id, parent], full, now);
      if (way !== 'prompt') hope = true;
      if (!ask || !ready) continue;
      const taken = takeNews(trackerDir, id, now);
      if (!taken) return;
      const text = newsLine(taken.news, latest);
      let typed = false;
      try {
        typed = text !== undefined && (await this.#d.terminals.typeIdle({ ...ask, text })) === undefined;
      } finally {
        if (!typed) returnNews(trackerDir, id, taken);
      }
      if (!typed) continue;
      this.#row.set(e.sessionId, { comments: row.comments + (taken.news.checks ? 0 : 1), ci: row.ci + (taken.news.checks ? 1 : 0), at: now });
      this.#toldAt.set(id, now);
      toldNews(taken);
      return;
    }
    if (!hope) this.#withPrompt.add(id);
  }
}
