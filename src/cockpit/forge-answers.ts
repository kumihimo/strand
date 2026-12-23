// What the forges answered about the pull requests, kept for a while (ADR 0057), so that the Board and the news ask
// once between them, no more often than needed, and leave a forge that fails alone for a time.
import { ForgeError, type Checks, type Forge, type Remark } from '../core/forge.ts';
import type { PullInfo } from '../core/gitea.ts';

export type Origin = { owner: string; repo: string };
/** A pull request and, while it is open, its checks. `error`: why they, or all of it, could not be read again. */
export type PullAnswer = { pull: PullInfo; checks?: Checks; error?: unknown };

const MIN = 60_000;
/** How long an answer is used at least: an open pull request, one that is over, none found. */
const OPEN_MS = 30_000;
const OVER_MS = 2 * MIN;
const NONE_MS = MIN;
/**
 * And at least this long for each open pull request of the forge, so that many are asked about less often. GitHub allows
 * an account 5000 calls an hour, for all its programs. A renewal costs three (the pull request and two for its checks),
 * so all of them together cost at most 900 an hour, whatever their number. A Gitea sets no such limit of itself.
 */
const EACH_MS = { GitHub: 12_000, Gitea: 5_000 };
/** The same for the ones that are over or not found, of which each renewal is one call. */
const EACH_OVER_MS = 24_000;
/** Finished checks are read again this often: somebody may run them again. */
const CHECKS_MS = 2 * MIN;
/** A new commit without any check is asked about each time for this long: its CI may still start. */
const NO_CI_MS = 10 * MIN;
/** What was answered counts for this long while the forge does not answer again. Then the CI is not known. */
const STALE_MS = 5 * MIN;
/** An answer this new is not asked for again when somebody opens its bead. */
const FRESH_MS = 5_000;
/** The comments are read again this often even when the pull request says nothing changed. */
const REMARKS_MS = 10 * MIN;
/** And at least this long for each open pull request: reading them takes three calls or more. */
const EACH_REMARKS_MS = 48_000;
/**
 * At most this many old answers of a forge are renewed in RENEW_WINDOW_MS, the oldest first, so waking from sleep asks for
 * a few at a time. The ones that are over have their own count, and take no turn of an open one.
 */
const RENEWALS = 6;
const RENEWALS_OVER = 2;
const RENEW_WINDOW_MS = 10_000;
/** Something nobody asked for in this long counts no more: its bead is closed or gone. */
const WANTED_MS = 3 * MIN;
/** Answers of one time do not grow old at one time: each lasts up to this much shorter or longer. */
const SPREAD = 0.2;
/** The wait after the second failure in a row; it doubles up to the longest. The first may be tried again at once. */
const HOLD_MS = 30_000;
const LONGEST_HOLD_MS = 5 * MIN;
/** After a forge did not say who we are. */
const ME_AGAIN_MS = 60 * MIN;

type Hold = { failures: number; at: number; until: number; error: unknown };
type Entry = {
  key: string;
  forge: Forge['name'];
  answer?: PullAnswer;
  /** When it was answered (0: never), how much longer than usual that lasts, and when it was last asked for. */
  at: number;
  spread: number;
  wanted: number;
  checksAt: number;
  shaAt: number;
  /** Somebody opened its bead. */
  soon?: boolean;
  pending?: Promise<PullAnswer | undefined>;
};

const isOpen = (e: Entry): boolean => e.answer?.pull.state === 'open';
const lasts = (forge: Forge['name'], open: number): number => Math.max(OPEN_MS, open * EACH_MS[forge]);

/** The Model asks this often while the Board is hidden (news-watch.ts), and more often while it is shown. */
const REFRESH_MS = 30_000;
/**
 * The longest an open pull request waits to be asked about again, with `open` of them on that forge, while the forge
 * answers and the PC does not sleep: what an answer lasts, then the refresh after it, then a turn when all are due at once.
 */
export const longestWait = (forge: Forge['name'], open: number): number =>
  Math.ceil((lasts(forge, open) * (1 + SPREAD) + REFRESH_MS * (1 + Math.ceil(open / RENEWALS))) / 1000) * 1000;

/** What one question is kept under. */
export const pullKey = (forge: Forge['name'], at: Origin, branch: string, number?: number): string => `${forge} ${at.owner}/${at.repo} ${branch}${number === undefined ? '' : ` ${number}`}`;

export class ForgeAnswers {
  readonly #clock: () => number;
  readonly #random: () => number;
  readonly #pulls = new Map<string, Entry>();
  readonly #remarks = new Map<string, { at: number; updatedAt?: string }>();
  /** By forge name, or by the key of what was asked. */
  readonly #holds = new Map<string, Hold>();
  readonly #me = new Map<string, { login?: string; until: number }>();
  /** When answers were renewed lately, by forge and kind. */
  readonly #renewed = new Map<string, number[]>();
  #last = 0;
  #behind = 0;

  constructor(o: { now?: () => number; random?: () => number } = {}) {
    this.#clock = o.now ?? Date.now;
    this.#random = o.random ?? Math.random;
  }

  /** The time, which never goes back: when the PC's clock is set back, it goes on from where it was. */
  #now(): number {
    const t = this.#clock();
    if (t < this.#last) this.#behind += this.#last - t;
    this.#last = t;
    return t + this.#behind;
  }

  /** Why this may not be asked now. */
  #held(forge: Forge['name'], key: string): Hold | undefined {
    const now = this.#now();
    return [forge, key].map((k) => this.#holds.get(k)).find((h) => h !== undefined && now < h.until);
  }

  /** Ask, unless this or the whole forge is held back: then the last error comes again. */
  async #ask<T>(forge: Forge, key: string, f: () => Promise<T>): Promise<T> {
    const held = this.#held(forge.name, key);
    if (held) throw held.error;
    const began = this.#now();
    try {
      const v = await f();
      this.#holds.delete(forge.name);
      this.#holds.delete(key);
      return v;
    } catch (e) {
      const wide = e instanceof ForgeError && e.wide;
      this.#hold(wide ? forge.name : key, e, began);
      throw e;
    }
  }

  #hold(key: string, error: unknown, began: number): void {
    const last = this.#holds.get(key);
    // Calls that were out together fail together, and a client says its last error again: one failure.
    if (last && (last.error === error || began <= last.at)) return;
    const failures = (last?.failures ?? 0) + 1;
    const asked = error instanceof ForgeError ? error.retryAfterMs : undefined;
    const wait = asked ?? (failures === 1 ? 0 : Math.min(HOLD_MS * 2 ** (failures - 2), LONGEST_HOLD_MS));
    this.#holds.set(key, { failures, at: this.#now(), until: this.#now() + wait, error });
  }

  /** The pull requests of a forge that somebody still asks for, those that are open or the others. */
  #peers(forge: Forge['name'], open: boolean): Entry[] {
    const now = this.#now();
    return [...this.#pulls.values()].filter((e) => e.forge === forge && e.at > 0 && isOpen(e) === open && now - e.wanted < WANTED_MS);
  }

  /**
   * The branch's pull request, by the number of the bead's label, and its checks: the answer of a moment ago, or a new one.
   * While the forge does not answer, the last answer. Throws when there is none. Another number is another question, so a
   * branch that is used again is asked about at once.
   */
  async pull(forge: Forge, at: Origin, branch: string, number?: number): Promise<PullAnswer | undefined> {
    const key = pullKey(forge.name, at, branch, number);
    const now = this.#now();
    const e = this.#pulls.get(key) ?? { key, forge: forge.name, at: 0, spread: 1, wanted: now, checksAt: 0, shaAt: 0 };
    this.#pulls.set(key, e);
    e.wanted = now;
    if (e.pending) return e.pending;
    if (e.at > 0 && !this.#turn(e, now)) return e.answer;
    e.pending = this.#ask(forge, key, () => this.#read(forge, at, branch, number, e))
      .catch((error): PullAnswer => {
        if (!e.answer) throw error;
        const { pull, checks } = e.answer;
        return { pull, ...(checks && this.#now() - e.at < STALE_MS ? { checks } : {}), error };
      })
      .finally(() => {
        e.pending = undefined;
      });
    return e.pending;
  }

  /** Somebody looks at this one: it is asked about at the next `pull`, within the limits. False when there is no need, or no turn left. */
  renew(key: string): boolean {
    const e = this.#pulls.get(key);
    const now = this.#now();
    if (!e || e.at === 0 || now - e.at < FRESH_MS || this.#held(e.forge, key)) return false;
    e.soon = true;
    return this.#lately(e, now).length < (isOpen(e) ? RENEWALS : RENEWALS_OVER);
  }

  /** When answers of its forge and kind were renewed in the last seconds. */
  #lately(e: Entry, now: number): number[] {
    return (this.#renewed.get(`${e.forge} ${isOpen(e)}`) ?? []).filter((t) => now - t < RENEW_WINDOW_MS);
  }

  /** Whether an answer is old, and none that is older waits for the turn it would take. A renewal held back is no turn. */
  #turn(e: Entry, now: number): boolean {
    const open = isOpen(e);
    const peers = this.#peers(e.forge, open);
    const base = open ? lasts(e.forge, peers.length) : Math.max(e.answer ? OVER_MS : NONE_MS, peers.length * EACH_OVER_MS);
    const due = (x: Entry): boolean => x.soon === true || now - x.at >= base * x.spread;
    if (!due(e)) return false;
    if (this.#held(e.forge, e.key)) return true; // It says the last error and asks nothing.
    const lately = this.#lately(e, now);
    const before = e.soon ? 0 : peers.filter((x) => x.at < e.at && !x.pending && due(x) && !this.#held(x.forge, x.key)).length;
    if (lately.length + before >= (open ? RENEWALS : RENEWALS_OVER)) return false;
    this.#renewed.set(`${e.forge} ${open}`, [...lately, now]);
    return true;
  }

  async #read(forge: Forge, at: Origin, branch: string, number: number | undefined, e: Entry): Promise<PullAnswer | undefined> {
    const pull = await forge.findPullForBranch(at.owner, at.repo, branch, number);
    const now = this.#now();
    const last = e.answer;
    const answer = (a: PullAnswer | undefined): PullAnswer | undefined => {
      Object.assign(e, { answer: a, at: now, soon: false, spread: 1 - SPREAD + 2 * SPREAD * this.#random() });
      return a;
    };
    if (pull?.state !== 'open') return answer(pull && { pull });
    if (pull.headSha === '') return answer({ pull, error: new ForgeError(`${forge.name} gave no commit for pull request ${pull.number}`) });
    const sameSha = last?.pull.headSha === pull.headSha;
    if (!sameSha) e.shaAt = now;
    const known = sameSha ? last?.checks : undefined;
    const old =
      !known || !known.done || last!.error !== undefined || e.soon || last!.pull.updatedAt !== pull.updatedAt || now - e.checksAt >= CHECKS_MS || (known.state === 'none' && now - e.shaAt < NO_CI_MS);
    if (!old) return answer({ pull, checks: known });
    try {
      const checks = await this.#ask(forge, `${e.key} checks`, () => forge.checks(at.owner, at.repo, pull.headSha));
      e.checksAt = now;
      return answer({ pull, checks });
    } catch (error) {
      if (error instanceof ForgeError && error.wide) throw error;
      // The pull request and its comments can still be read.
      return answer({ pull, ...(known && now - e.checksAt < STALE_MS ? { checks: known } : {}), error });
    }
  }

  /** The reviews and comments, when there may be new ones since the last read; else undefined. */
  async remarks(forge: Forge, at: Origin, pull: PullInfo): Promise<Remark[] | undefined> {
    const key = `${forge.name} ${at.owner}/${at.repo}#${pull.number}`;
    const last = this.#remarks.get(key);
    const age = last ? this.#now() - last.at : Infinity;
    const again = Math.max(pull.updatedAt === undefined ? CHECKS_MS : REMARKS_MS, this.#peers(forge.name, true).length * EACH_REMARKS_MS);
    if (age < again && last!.updatedAt === pull.updatedAt) return undefined;
    const list = await this.#ask(forge, key, () => forge.remarks(at.owner, at.repo, pull.number));
    this.#remarks.set(key, { at: this.#now(), updatedAt: pull.updatedAt });
    return list;
  }

  /** Read the comments again next time: what was read last could not be kept. */
  remarksLost(forge: Forge, at: Origin, pull: PullInfo): void {
    this.#remarks.delete(`${forge.name} ${at.owner}/${at.repo}#${pull.number}`);
  }

  /** Our login there, or undefined when the forge does not say. */
  async me(forge: Forge): Promise<string | undefined> {
    const last = this.#me.get(forge.name);
    if (last && this.#now() < last.until) return last.login;
    try {
      const login = await this.#ask(forge, `${forge.name} me`, () => forge.me());
      this.#me.set(forge.name, { login, until: Infinity });
      return login;
    } catch (e) {
      // A token that may not ask this can still read pull requests.
      if (!(e instanceof ForgeError && e.wide)) this.#me.set(forge.name, { until: this.#now() + ME_AGAIN_MS });
      return undefined;
    }
  }
}
