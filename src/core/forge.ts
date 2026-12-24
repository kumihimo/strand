import type { CiState, PullInfo } from './gitea.ts';

/** The CI of one commit. `failed` has the names as the forge gives them: others wrote them (core/news.ts makes them safe). */
export type Checks = { state: CiState; failed: string[]; /** No check still runs or waits. */ done: boolean };

/**
 * One thing somebody said on a pull request. No text of it, since nothing in Strand may use that. The first letter of
 * `key` says what it is: `r` a review, `l` a comment on a line, `c` a plain comment. An edit keeps the key.
 */
export type Remark = { key: string; by?: string };

/** What `strand pr` and the cockpit need from a forge. Gitea and GitHub both provide it. */
export type Forge = {
  name: 'Gitea' | 'GitHub';
  /**
   * The branch's open pull request if any, else its merged one, else a closed one. One from a fork is not the branch's,
   * unless it is `number`, the one a bead's label names: that goes before others of its state.
   */
  findPullForBranch(owner: string, repo: string, branch: string, number?: number): Promise<PullInfo | undefined>;
  checks(owner: string, repo: string, sha: string): Promise<Checks>;
  /** Every review and comment on a pull request. A review not sent yet is left out. */
  remarks(owner: string, repo: string, number: number): Promise<Remark[]>;
  /** The login Strand uses here, which is the one a session comments with. */
  me(): Promise<string>;
  createPull(owner: string, repo: string, p: { head: string; base: string; title: string; body: string }): Promise<PullInfo>;
};

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.toLowerCase() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The forge for a repo, by the lower-cased host of its origin: github.com is GitHub, the configured Gitea's host is
 * Gitea, and an unknown host (undefined) stays with Gitea as before. With no Gitea URL, a Gitea client given here
 * (only tests inject one) answers for every host but github.com. Any other host has no forge.
 */
export function pickForge(host: string | undefined, o: { giteaUrl?: string; gitea?: Forge; github?: Forge }): Forge | undefined {
  if (host === undefined) return o.gitea;
  if (host === 'github.com') return o.github;
  if (o.giteaUrl === undefined || host === hostOf(o.giteaUrl)) return o.gitea;
  return undefined;
}

/** The longest wait a forge can ask for. */
const MAX_RETRY_MS = 60 * 60_000;

/**
 * A forge that did not answer as asked. `wide`: the next call will fail too, whatever it asks for (out of reach, not
 * signed in, over a limit). `retryAfterMs`: how long the forge said to wait. `status`: the HTTP status, when it is known.
 */
export class ForgeError extends Error {
  readonly wide: boolean;
  readonly retryAfterMs?: number;
  readonly status?: number;
  constructor(message: string, o: { wide?: boolean; retryAfterMs?: number; status?: number } = {}) {
    super(message);
    if (o.status !== undefined) this.status = o.status;
    this.wide = o.wide === true;
    if (o.retryAfterMs !== undefined && Number.isFinite(o.retryAfterMs) && o.retryAfterMs > 0) this.retryAfterMs = Math.min(o.retryAfterMs, MAX_RETRY_MS);
  }
}

/** A Retry-After header, seconds or a date, in ms from `now`. */
export function retryAfter(header: string | null, now = Date.now()): number | undefined {
  const text = header?.trim();
  if (!text) return undefined;
  const ms = /^\d+$/.test(text) ? Number(text) * 1000 : Date.parse(text) - now;
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * Read pages until one is short, has nothing new, or `max` is reached. A forge that ignores the page number sends the
 * same page again.
 */
export async function pages<T extends { id: number }>(size: number, max: number, page: (n: number) => Promise<unknown>): Promise<T[]> {
  const all = new Map<number, T>();
  for (let n = 1; n <= max; n++) {
    const got = withIds<T>(await page(n));
    const before = all.size;
    for (const x of got) all.set(x.id, x);
    if (got.length < size || all.size === before) break;
  }
  return [...all.values()];
}

/** The parts of a pull request that both forges send, before anybody looked at them. */
export type RawPull = {
  number: number;
  state: string;
  merged?: boolean;
  merged_at?: string | null;
  html_url: string;
  updated_at?: string;
  user?: { login?: string } | null;
  head: { ref: string; label?: string; sha: string; repo?: { full_name?: string } | null };
  base?: { repo?: { full_name?: string } | null };
};

const text = (v: unknown, max = 200): v is string => typeof v === 'string' && v !== '' && v.length <= max;

/** The entries of a list that a forge sent: what is no list has none, and what is no object is none. */
export const rows = <T extends object>(v: unknown): T[] => (Array.isArray(v) ? v.filter((x): x is T => typeof x === 'object' && x !== null) : []);

/** The same with ids: only a whole number is one, since it becomes part of a key. */
export const withIds = <T extends { id: number }>(v: unknown): T[] => rows<T>(v).filter((x) => Number.isSafeInteger(x.id) && x.id > 0);

/** Who wrote something, when the forge says so. */
export const byOf = (x: { user?: { login?: string } | null }): { by?: string } => (text(x.user?.login) ? { by: x.user.login } : {});

/**
 * A pull request as Strand uses it, or undefined when its number or state is not what it must be. The number is said to a
 * session and the commit goes into an address, so neither may be a text that somebody made up. One with no such commit,
 * as a merged one can be, has an empty one.
 */
export function pullOf(p: RawPull, branch: string): PullInfo | undefined {
  if (!Number.isSafeInteger(p.number) || p.number < 1 || (p.state !== 'open' && p.state !== 'closed')) return undefined;
  if (!text(branch, 1000)) return undefined;
  const sha = p.head?.sha;
  const { by } = byOf(p);
  return {
    number: p.number,
    state: p.state,
    merged: p.merged === true || (p.merged === undefined && text(p.merged_at)),
    headSha: text(sha) && /^[A-Za-z0-9]+$/.test(sha) ? sha : '',
    headRef: branch,
    url: typeof p.html_url === 'string' ? p.html_url : '',
    ...(text(p.updated_at) ? { updatedAt: p.updated_at } : {}),
    ...(by ? { author: by } : {}),
  };
}

/**
 * Whether the branch of a pull request is in the repo itself. A fork can have a branch of any name, and one whose repo is
 * gone (null) was a fork too. A renamed repo sends its new name on both sides.
 */
function ownBranch(p: RawPull, owner: string, repo: string): boolean {
  const [head, base] = [p.head?.repo?.full_name, p.base?.repo?.full_name ?? `${owner}/${repo}`];
  return text(head) && text(base) && head.toLowerCase() === base.toLowerCase();
}

/** The one of these pull requests, all of one branch, that findPullForBranch answers with. */
export function pickPull(raw: RawPull[], branchOf: (p: RawPull) => string, at: { owner: string; repo: string; number?: number }): PullInfo | undefined {
  const mine = raw.flatMap((p) => {
    const pull = pullOf(p, branchOf(p));
    const own = ownBranch(p, at.owner, at.repo);
    return pull && (own || pull.number === at.number) ? [own ? pull : { ...pull, fork: true as const }] : [];
  });
  mine.sort((a, b) => Number(b.number === at.number) - Number(a.number === at.number));
  return mine.find((p) => p.state === 'open') ?? mine.find((p) => p.merged) ?? mine[0];
}

/** So many questions in a row without an answer in time, and the forge is taken to be out of reach. One alone is a slow question. */
const SILENT = 3;

/** Counts them for one client. */
export function silence(): { answered(): void; late(message: string): ForgeError } {
  let n = 0;
  return {
    answered: () => void (n = 0),
    late: (message) => new ForgeError(message, { wide: ++n >= SILENT }),
  };
}

/** The forge answered, but not with what was asked for. */
export function odd(forge: string): never {
  throw new ForgeError(`${forge} sent an answer that Strand cannot use. Try again later.`);
}

export function loginOf(v: unknown): string {
  const login = (v as { login?: unknown } | null)?.login;
  return text(login) ? login : odd('The forge');
}
