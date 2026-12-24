import { ForgeError, byOf, loginOf, odd, pages, pickPull, pullOf, retryAfter, rows, silence, withIds, type Checks, type RawPull, type Remark } from './forge.ts';
import { sentence } from './names.ts';

export type CiState = 'none' | 'pending' | 'running' | 'success' | 'failure';

export type PullInfo = {
  number: number;
  state: 'open' | 'closed';
  merged: boolean;
  /** Its branch is in another repo, a fork: somebody else may push to it. */
  fork?: true;
  /** Empty when the forge gives none. */
  headSha: string;
  headRef: string;
  url: string;
  /** Moves with every commit, review and comment. */
  updatedAt?: string;
  /** Who opened it. */
  author?: string;
};

type RawRun = {
  id: number;
  status: string;
  conclusion?: string | null;
  workflow_id?: number | string;
  path?: string;
  name?: string;
  display_title?: string;
};

type RawStatus = { context?: string; status?: string };
type RawReview = { id: number; state?: string; body?: string; comments_count?: number; user?: { login?: string } | null };
type RawComment = { id: number; user?: { login?: string } | null };

const PAGE_SIZE = 50;
/** The most pages of one list that are read. */
const MAX_PAGES = 10;
/** Line comments cost a call per review: at most this many reviews, the newest. */
const MAX_REVIEWS = 30;
const TIMEOUT_MS = 3000;

/** Which workflow a run belongs to: workflow_id, else the workflow file (path without @ref), else its name. */
function workflowKey(r: RawRun): string {
  if (r.workflow_id !== undefined && r.workflow_id !== null) return `id:${r.workflow_id}`;
  if (r.path) return `path:${r.path.replace(/@.*$/, '')}`;
  return `name:${r.name ?? ''}`;
}

/** The latest run of each workflow. */
function latestRuns(runs: RawRun[]): RawRun[] {
  const latest = new Map<string, RawRun>();
  for (const r of runs) {
    const k = workflowKey(r);
    const cur = latest.get(k);
    if (!cur || r.id > cur.id) latest.set(k, r);
  }
  return [...latest.values()];
}

/** Any failure wins, then running, then pending; success only when all succeeded. */
function combine(states: CiState[]): CiState {
  if (states.length === 0) return 'none';
  for (const s of ['failure', 'running', 'pending'] as const) if (states.includes(s)) return s;
  return 'success';
}

/**
 * The PR's branch name. `ref` is it, until a merged PR's branch is deleted: then `ref` is `refs/pull/<n>/head`, and
 * `label` keeps the name.
 */
function branchOf(p: RawPull): string {
  return /^refs\/pull\//.test(p.head?.ref) && p.head.label ? p.head.label : p.head?.ref;
}

const nameOf = (v: unknown): string => (typeof v === 'string' ? v : '');

/** A workflow's name, else its file's. Never `display_title`, which is the title of a commit or a PR. */
const runName = (r: RawRun): string => nameOf(r.name) || nameOf(r.path).replace(/@.*$/, '').split('/').pop() || '';

/** A conclusion that is no failure. A cancelled run is one, as on GitHub: the commit was not checked. */
const PASSED = new Set(['success', 'skipped', 'neutral']);

/** A commit status as a CI state. A `warning` is no failure. */
function mapStatus(s: RawStatus): CiState {
  if (s.status === 'failure' || s.status === 'error') return 'failure';
  return s.status === 'pending' ? 'pending' : 'success';
}

function mapRun(run: RawRun): CiState {
  switch (run.status) {
    case 'completed':
      return PASSED.has(run.conclusion ?? '') ? 'success' : 'failure';
    case 'in_progress':
    case 'running':
      return 'running';
    default:
      return 'pending';
  }
}

export function createGitea(o: { baseUrl: string; token: string; fetch?: typeof fetch; timeoutMs?: number }) {
  const base = o.baseUrl.replace(/\/+$/, '');
  const doFetch = o.fetch ?? fetch;
  const timeoutMs = o.timeoutMs ?? TIMEOUT_MS;

  // Set when the host cannot be reached: later calls fail at once, so one bad host costs one round of timeouts per run.
  const waits = silence();
  let unreachable: Error | undefined;

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    if (unreachable) throw unreachable;
    const headers: Record<string, string> = { Authorization: `token ${o.token}`, Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    let res: Response;
    try {
      res = await doFetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      const error = timedOut ? waits.late(`Gitea did not answer within ${timeoutMs / 1000} s. Try again later.`) : new ForgeError(`Gitea could not be reached. Check its address under Settings > Git and pull requests. ${sentence((e as Error).message)}`, { wide: true });
      if (error.wide) unreachable = error;
      throw error;
    }
    waits.answered();
    if (!res.ok) {
      const { status } = res;
      const e = new ForgeError(`Gitea refused this (HTTP ${status}).${status === 401 || status === 403 ? ' Check the token, and what it may do.' : ''}`, { status, wide: status === 401 || status === 429 || status === 503, retryAfterMs: retryAfter(res.headers.get('retry-after')) });
      e.cause = `${method} ${path}`; // for whoever reads the log, not for the message
      // Over its limit, or down: the other beads of this refresh need not ask as well.
      if (status === 429 || status === 503) unreachable = e;
      throw e;
    }
    return (await res.json()) as T;
  }

  const repoPath = (owner: string, repo: string) =>
    `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  /** The runs of Gitea Actions for a commit. An older Gitea, or one without Actions, answers 404: it has none. */
  const runsOf = async (owner: string, repo: string, sha: string): Promise<RawRun[]> => {
    try {
      const got = await call<{ workflow_runs?: unknown } | null>('GET', `${repoPath(owner, repo)}/actions/runs?head_sha=${encodeURIComponent(sha)}`);
      return rows<RawRun>(got?.workflow_runs);
    } catch (e) {
      if (e instanceof ForgeError && e.status === 404) return [];
      throw e;
    }
  };

  return {
    name: 'Gitea' as const,

    /** Open PRs are checked first (cheap). */
    async findPullForBranch(owner: string, repo: string, branch: string, number?: number): Promise<PullInfo | undefined> {
      const pages = async function* (state: 'open' | 'all') {
        for (let page = 1; ; page++) {
          const pulls = rows<RawPull>(await call<unknown>(
            'GET',
            `${repoPath(owner, repo)}/pulls?state=${state}&limit=${PAGE_SIZE}&page=${page}`,
          ));
          yield pickPull(pulls.filter((p) => branchOf(p) === branch), branchOf, { owner, repo, number });
          if (pulls.length < PAGE_SIZE) return;
        }
      };
      for await (const hit of pages('open')) if (hit?.state === 'open') return hit;
      let closed: PullInfo | undefined;
      for await (const hit of pages('all')) {
        if (hit?.merged) return hit;
        closed ??= hit;
      }
      return closed;
    },

    /**
     * The runs of Gitea Actions decide. The commit's statuses have the names of its jobs, so they are asked when a run
     * failed, and when there is no run: another CI reports only there. Without an answer the workflows' names do.
     */
    async checks(owner: string, repo: string, sha: string): Promise<Checks> {
      const runs = latestRuns(await runsOf(owner, repo, sha));
      const states = runs.map(mapRun);
      const state = combine(states);
      const done = !states.some((s) => s === 'running' || s === 'pending');
      if (state !== 'failure' && state !== 'none') return { state, failed: [], done };
      const failed = runs.filter((r) => mapRun(r) === 'failure').map(runName);
      let statuses: RawStatus[];
      try {
        statuses = rows<RawStatus>((await call<{ statuses?: unknown } | null>('GET', `${repoPath(owner, repo)}/commits/${encodeURIComponent(sha)}/status`))?.statuses);
      } catch (e) {
        if (e instanceof ForgeError && e.wide) throw e;
        return { state, failed, done };
      }
      const names = statuses.filter((s) => mapStatus(s) === 'failure').map((s) => nameOf(s.context));
      if (state === 'failure') return { state, failed: names.length > 0 ? names : failed, done };
      const other = statuses.map(mapStatus);
      return { state: combine(other), failed: names, done: !other.includes('pending') };
    },

    /**
     * Reviews, their line comments and the plain comments. A review that was only asked for or not sent yet is none. A
     * reply to a line comment is in the review it replies to, by whoever wrote it.
     */
    async remarks(owner: string, repo: string, number: number): Promise<Remark[]> {
      const at = repoPath(owner, repo);
      const list = <T extends { id: number }>(path: string) => pages<T>(PAGE_SIZE, MAX_PAGES, (n) => call<unknown>('GET', `${at}/${path}?limit=${PAGE_SIZE}&page=${n}`));
      const reviews = (await list<RawReview>(`pulls/${number}/reviews`)).filter((r) => r.state !== 'PENDING' && r.state !== 'REQUEST_REVIEW');
      const out: Remark[] = [];
      // A review with nothing but line comments is counted by those.
      for (const r of reviews) if (r.state !== 'COMMENT' || nameOf(r.body).trim()) out.push({ key: `r${r.id}`, ...byOf(r) });
      const withLines = reviews.filter((r) => (r.comments_count ?? 0) > 0).sort((a, b) => b.id - a.id);
      for (const r of withLines.slice(0, MAX_REVIEWS)) {
        for (const c of withIds<RawComment>(await call<unknown>('GET', `${at}/pulls/${number}/reviews/${r.id}/comments`))) out.push({ key: `l${c.id}`, ...byOf(c) });
      }
      for (const c of await list<RawComment>(`issues/${number}/comments`)) out.push({ key: `c${c.id}`, ...byOf(c) });
      return out;
    },

    async me(): Promise<string> {
      return loginOf(await call<unknown>('GET', '/api/v1/user'));
    },

    async createPull(
      owner: string,
      repo: string,
      p: { head: string; base: string; title: string; body: string },
    ): Promise<PullInfo> {
      const made = await call<RawPull>('POST', `${repoPath(owner, repo)}/pulls`, p);
      return pullOf(made, branchOf(made)) ?? odd('Gitea');
    },
  };
}

export function parseRemote(url: string): { baseUrl: string; owner: string; repo: string } {
  const fail = (): never => {
    throw new Error(`The remote ${url} is not an address Strand can read. Correct it with git remote set-url.`);
  };
  const split = (path: string) => {
    const parts = path.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/, '').split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return fail();
    return { owner: parts[0], repo: parts[1] };
  };

  const scp = /^[^@/\s]+@([^:/\s]+):(?!\/)(.+)$/.exec(url);
  if (scp) return { baseUrl: `https://${scp[1]}`, ...split(scp[2]) };

  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return fail();
  }
  if (u.protocol === 'ssh:') return { baseUrl: `https://${u.hostname}`, ...split(u.pathname) };
  if (u.protocol === 'http:' || u.protocol === 'https:') {
    return { baseUrl: `${u.protocol}//${u.host}`, ...split(u.pathname) };
  }
  return fail();
}
