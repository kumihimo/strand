import { run, ToolMissingError } from './exec.ts';
import { ForgeError, byOf, loginOf, odd, pages, pickPull, pullOf, rows, silence, withIds, type Checks, type RawPull, type Remark } from './forge.ts';
import type { CiState, PullInfo } from './gitea.ts';
import { sentence } from './names.ts';

/** Runs `gh` with these arguments: the seam tests replace. */
export type GhRunner = (
  args: string[],
  opts: { input?: string; timeoutMs: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

type RawCheckRun = { name?: string; status: string; conclusion: string | null };

/** GitHub's combined commit status. With no statuses at all its state is `pending`, so `total_count` decides. */
type RawCombinedStatus = { state: string; total_count: number; statuses?: { context?: string; state?: string }[] };
type RawReview = { id: number; state?: string; body?: string | null; user?: { login?: string } | null };
type RawComment = { id: number; user?: { login?: string } | null };

const PAGE_SIZE = 100;
/** The most pages of one list that are read: each is a `gh` process. The newest are read of plain comments and comments on lines. */
const MAX_PAGES = 10;
/** The wait when GitHub refuses for a limit and does not say until when. */
const LIMIT_WAIT_MS = 60_000;

const TIMEOUT_MS = 3000;
const FAILED = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure']);
const WAITING = new Set(['queued', 'waiting', 'requested', 'pending']);

const nameOf = (v: unknown): string => (typeof v === 'string' ? v : '');

/** One CI state for a commit: any failure wins, then running, then pending; `neutral` and `skipped` count as success. */
export function combineCheckRuns(runs: RawCheckRun[]): CiState {
  if (runs.length === 0) return 'none';
  if (runs.some((r) => r.conclusion !== null && FAILED.has(r.conclusion))) return 'failure';
  if (runs.some((r) => r.status === 'in_progress')) return 'running';
  if (runs.some((r) => WAITING.has(r.status))) return 'pending';
  return 'success';
}

/** The combined commit status as a CI state: `error` counts as a failure, and no statuses as no CI. */
export function statusToCi(s: RawCombinedStatus): CiState {
  if (s.total_count === 0) return 'none';
  if (s.state === 'failure' || s.state === 'error') return 'failure';
  if (s.state === 'success') return 'success';
  return 'pending';
}

const RANK: CiState[] = ['none', 'success', 'pending', 'running', 'failure'];

/** The worse of two CI states: failure, then running, then pending, then success, then none. */
function worse(a: CiState, b: CiState): CiState {
  return RANK.indexOf(a) >= RANK.indexOf(b) ? a : b;
}

const defaultGh: GhRunner = (args, opts) => run('gh', args, opts);

/**
 * A GitHub forge client that drives `gh api`, so `gh` owns sign-in and no token is stored. github.com only.
 * Like the Gitea client, a missing `gh`, a signed-out one or several timeouts in a row are remembered and later calls fail at once.
 */
export function createGitHub(o: { gh?: GhRunner; timeoutMs?: number } = {}) {
  const gh = o.gh ?? defaultGh;
  const timeoutMs = o.timeoutMs ?? TIMEOUT_MS;
  const waits = silence();
  let unreachable: Error | undefined;

  async function api<T>(args: string[], input?: string): Promise<T> {
    if (unreachable) throw unreachable;
    const path = args.find((a) => a.startsWith('repos/')) ?? args[0]!;
    let r: { code: number; stdout: string; stderr: string };
    try {
      r = await gh(['api', ...args], input === undefined ? { timeoutMs } : { input, timeoutMs });
    } catch (e) {
      const missing = e instanceof ToolMissingError || (e as NodeJS.ErrnoException).code === 'ENOENT';
      const error = missing ? new ForgeError('The GitHub CLI (gh) was not found. Install it and run gh auth login.', { wide: true }) : waits.late(`GitHub did not answer. ${sentence((e as Error).message)}`);
      if (error.wide) unreachable = error;
      throw error;
    }
    waits.answered();
    if (r.code !== 0) {
      const first = r.stderr.trim().split('\n')[0] ?? '';
      if (/gh auth login|HTTP 401|Bad credentials/i.test(r.stderr)) {
        unreachable = new ForgeError('The GitHub CLI is not signed in. Run gh auth login.', { wide: true });
        throw unreachable;
      }
      if (/rate limit|HTTP 429/i.test(r.stderr)) {
        unreachable = new ForgeError(`GitHub refused this. ${sentence(first)}`, { wide: true, retryAfterMs: await untilReset() });
        throw unreachable;
      }
      throw new ForgeError(`GitHub refused this. ${sentence(first)}`, { wide: /HTTP 503|error connecting/i.test(r.stderr) });
    }
    return JSON.parse(r.stdout) as T;
  }

  /** How long GitHub's limit lasts. `gh` does not show the headers of an answer, and this question is free. */
  async function untilReset(): Promise<number> {
    try {
      const r = await gh(['api', 'rate_limit'], { timeoutMs });
      const core = (JSON.parse(r.stdout) as { resources?: { core?: { remaining?: number; reset?: number } } }).resources?.core;
      if (core?.remaining === 0 && typeof core.reset === 'number') return Math.max(LIMIT_WAIT_MS, core.reset * 1000 - Date.now());
    } catch {
      // The usual wait does.
    }
    return LIMIT_WAIT_MS;
  }

  const repoPath = (owner: string, repo: string) => `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  return {
    name: 'GitHub' as const,

    async findPullForBranch(owner: string, repo: string, branch: string, number?: number): Promise<PullInfo | undefined> {
      const head = encodeURIComponent(`${owner}:${branch}`);
      // The filter names the owner only, who can have another repo with this branch.
      const pulls = rows<RawPull>(await api<unknown>([`${repoPath(owner, repo)}/pulls?state=all&head=${head}&per_page=50`]));
      return pickPull(pulls, (p) => p.head?.ref, { owner, repo, number });
    },

    /** Check runs (GitHub Actions and apps) and commit statuses (older CI) together: two calls. */
    async checks(owner: string, repo: string, sha: string): Promise<Checks> {
      const commit = `${repoPath(owner, repo)}/commits/${encodeURIComponent(sha)}`;
      const runs = rows<RawCheckRun>((await api<{ check_runs?: unknown } | null>([`${commit}/check-runs?per_page=100`]))?.check_runs);
      const status = await api<RawCombinedStatus>([`${commit}/status`]);
      const statuses = rows<{ context?: string; state?: string }>(status.statuses);
      return {
        state: worse(combineCheckRuns(runs), statusToCi(status)),
        failed: [
          ...runs.filter((r) => r.conclusion !== null && FAILED.has(r.conclusion)).map((r) => nameOf(r.name)),
          ...statuses.filter((s) => s.state === 'failure' || s.state === 'error').map((s) => nameOf(s.context)),
        ],
        done: !runs.some((r) => r.status === 'in_progress' || WAITING.has(r.status)) && !statuses.some((s) => s.state === 'pending'),
      };
    },

    /** Reviews, comments on lines and plain comments. A comment on one line is a review with no text too: counted once. */
    async remarks(owner: string, repo: string, number: number): Promise<Remark[]> {
      const at = repoPath(owner, repo);
      const page = (path: string, more = '') => (n: number) => api<unknown>([`${at}/${path}?${more}per_page=${PAGE_SIZE}&page=${n}`]);
      const out: Remark[] = [];
      for (const r of await pages<RawReview>(PAGE_SIZE, MAX_PAGES, page(`pulls/${number}/reviews`))) {
        if (r.state !== 'PENDING' && (r.state !== 'COMMENTED' || nameOf(r.body).trim())) out.push({ key: `r${r.id}`, ...byOf(r) });
      }
      const lines = await pages<RawComment>(PAGE_SIZE, MAX_PAGES, page(`pulls/${number}/comments`, 'sort=created&direction=desc&'));
      for (const c of lines) out.push({ key: `l${c.id}`, ...byOf(c) });
      // Plain comments come oldest first, whatever is asked for. So with more than a page of them the rest is read from the end.
      const plain = page(`issues/${number}/comments`);
      const comments = withIds<RawComment>(await plain(1));
      if (comments.length >= PAGE_SIZE) {
        const { comments: total } = await api<{ comments?: number }>([`${at}/issues/${number}`]);
        const last = Number.isSafeInteger(total) ? Math.ceil(total! / PAGE_SIZE) : 1;
        for (let n = last; n > 1 && n > last - MAX_PAGES + 1; n--) comments.push(...withIds<RawComment>(await plain(n)));
      }
      for (const c of new Map(comments.map((x) => [x.id, x])).values()) out.push({ key: `c${c.id}`, ...byOf(c) });
      return out;
    },

    async me(): Promise<string> {
      return loginOf(await api<unknown>(['user']));
    },

    /** The body goes in as JSON on stdin, so a title or body starting with `-` or `@` reaches GitHub as typed. */
    async createPull(
      owner: string,
      repo: string,
      p: { head: string; base: string; title: string; body: string },
    ): Promise<PullInfo> {
      const body = JSON.stringify({ head: p.head, base: p.base, title: p.title, body: p.body });
      const made = await api<RawPull>(['-X', 'POST', `${repoPath(owner, repo)}/pulls`, '--input', '-'], body);
      return pullOf(made, made.head?.ref) ?? odd('GitHub');
    },
  };
}
