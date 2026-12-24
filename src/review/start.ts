// A review from the engineer's press to its result, in a process of its own (ADR 0058): `strand review start`. The app and
// the TUI start the same command and end it with themselves. This process is the only one that writes the bead's review.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Ctx } from '../cli/ctx.ts';
import { modelArgs, repoPath } from '../cli/commands/work.ts';
import type { Bead } from '../core/bd.ts';
import { BEAD_ID } from '../core/bead-rules.ts';
import { homeDir, stateDir } from '../core/config.ts';
import { checkGit, reviewDiff, reviewRange, validSha } from '../core/diff.ts';
import { branchesOf, isContainerType, prsOf, repoOf } from '../core/facts.ts';
import { STOPPED, TIERS, isTierLabel, plainText, tierLabel, tierOf, type ReviewResult, type ReviewTier, type ReviewView, type RunTier } from '../core/review.ts';
import { cmdlineOf } from '../host/journal.ts';
import { killTree } from '../host/kill.ts';
import { ensurePrivateDir } from '../host/paths.ts';
import { agentEnv, checkClaude } from './agent.ts';
import { removeFolder } from './folder.ts';
import { REVIEW_LIMITS, Stopped, performReview } from './run.ts';
import { beadInReview, isRunGone, lockReviews, type ReviewLock } from './lock.ts';
import { BEAT_MS, ENDED, WHY_MAX, dropStop, readResult, readRunFile, runFiles, seenRun, stopAsked, writeResult, writeRun, type RunFile } from '../core/review-store.ts';

const STOP_POLL_MS = 300;

/** Save the tier the engineer chose, as the bead's one `review:` label. None takes the label away. */
export async function setTier(ctx: Pick<Ctx, 'beads'>, bead: Pick<Bead, 'id' | 'labels'>, tier: ReviewTier): Promise<void> {
  const want = tier === 'none' ? undefined : tierLabel(tier);
  const removeLabels = bead.labels.filter((l) => isTierLabel(l) && l !== want);
  const addLabels = want && !bead.labels.includes(want) ? [want] : [];
  if (removeLabels.length + addLabels.length > 0) await ctx.beads.update(bead.id, { removeLabels, addLabels });
}

type Reviewed = Pick<Bead, 'labels' | 'issue_type' | 'status'>;

/** The commits a review of the bead would look at, or why there is nothing to review. `head` as in `reviewRange`. */
export async function rangeOf(ctx: Pick<Ctx, 'config'>, bead: Reviewed & { id: string }, head?: string) {
  const none = (message: string) => ({ message, others: [] });
  if (isContainerType(bead.issue_type)) return none('Only a bead with a branch of its own can be reviewed.');
  if (bead.status === 'closed') return none('This bead is closed. Its pull request is not reviewed any more.');
  const repo = repoOf(bead);
  if (!repo) return none('This bead has no repo, so there is nothing to review. Choose one with Edit.');
  const dir = repoPath(ctx.config.workspaceRoot, bead);
  if (!dir) return none(`The repo folder ${repo} is not in the workspace. Clone it there.`);
  return reviewRange({ labels: bead.labels, repo, branches: branchesOf(bead.labels), dir, pr: prsOf(bead.labels).length > 0 }, head);
}

/** Where the code of a running review is. In Strand's own folder, not the repo, the tracker or the shared temp folder. */
const codeRoot = (env: NodeJS.ProcessEnv): string => path.join(stateDir(env, process.platform, homeDir(env)), 'reviews');
const codeFolder = (env: NodeJS.ProcessEnv, id: string, run: string): string => path.join(codeRoot(env), `${id}-${run.slice(0, 8)}`);

/**
 * End what a review left when its process was killed: its agents, known by the session id on their command line, so never
 * a process that only has the same pid, and its folder.
 */
export async function sweepReviews(trackerDir: string, env: NodeJS.ProcessEnv, log: (line: string) => void = () => {}): Promise<void> {
  for (const { id, run } of runFiles(trackerDir)) {
    if (!(await isRunGone(run))) continue;
    for (const a of run.agents) if ((await cmdlineOf(a.pid))?.includes(a.session)) await killTree(a.pid, { log });
    try {
      removeFolder(codeFolder(env, id, run.run));
      dropStop(trackerDir, id);
      writeRun(trackerDir, id, { ...run, state: 'stopped', why: ENDED, agents: [] });
    } catch (e) {
      log(`strand: could not clear a stopped review: ${plainText(e instanceof Error ? e.message : String(e), 200)}`);
    }
  }
}

/** What is known of the bead's review: the tier, what runs or did not finish, and the last result. */
export async function reviewView(ctx: Pick<Ctx, 'config'>, bead: Reviewed & { id: string }, head?: string): Promise<ReviewView> {
  const { trackerDir } = ctx.config;
  const view: ReviewView = { tier: tierOf(bead.labels) };
  const file = readRunFile(trackerDir, bead.id);
  const run = file && seenRun(file, await isRunGone(file));
  const result = readResult(trackerDir, bead.id);
  if (run) view.run = run;
  if (result) view.result = result;
  // It says what it looks at itself, and is asked for every other second.
  if (run?.state === 'running') return view;
  let range;
  try {
    range = await rangeOf(ctx, bead, head);
  } catch (e) {
    range = { message: plainText(e instanceof Error ? e.message : String(e), WHY_MAX) };
  }
  // Also when it is not here to be reviewed: a result for another commit is of an older one all the same.
  const known = 'message' in range ? validSha(head) : range.to;
  if (known) view.head = known;
  if ('message' in range) view.blocked = range.message;
  const other = await beadInReview(trackerDir);
  if (other && other !== bead.id) view.blocked ??= `A review of ${other} is running. Wait until it is done, or stop it.`;
  return view;
}

export type StartOptions = {
  tier: RunTier;
  /** The commit the forge says the pull request has. */
  head?: string;
  signal: AbortSignal;
  /** Everything was checked and the agents start now. */
  onStarted: () => void;
  agentMs?: number;
};

/** Review a bead. Throws why it did not start, or why there is no result; the second is in the bead's review too. */
export async function reviewBead(ctx: Ctx, id: string, o: StartOptions): Promise<ReviewResult> {
  if (!BEAD_ID.test(id)) throw new Error(`${plainText(id, 60)} is not a bead id.`);
  // Before any check, so that of two starts at once only one goes on.
  const lock = await lockReviews(ctx.config.trackerDir, id);
  try {
    return await reviewLocked(ctx, id, o, lock);
  } finally {
    lock.free();
  }
}

async function reviewLocked(ctx: Ctx, id: string, o: StartOptions, lock: ReviewLock): Promise<ReviewResult> {
  const { trackerDir } = ctx.config;
  await sweepReviews(trackerDir, ctx.env, ctx.err);
  const bead = await ctx.beads.show(id);
  const range = await rangeOf(ctx, bead, o.head);
  if ('message' in range) throw new Error(range.message);
  const repoDir = repoPath(ctx.config.workspaceRoot, bead)!;
  await checkGit(repoDir);
  const diff = await reviewDiff(repoDir, range.from, range.to, REVIEW_LIMITS);
  if (diff.total === 0) throw new Error(`The branch ${range.branch} has no changes to review. Commit and push them first.`);
  if (diff.tooLarge) throw new Error(`The pull request is too large to review: ${diff.total} files, or more than ${REVIEW_LIMITS.lines} lines. Split it.`);
  const claude = ctx.config.claudePath ?? 'claude';
  const env = agentEnv(ctx.env);
  await checkClaude(claude, env);
  o.signal.throwIfAborted();
  if (!lock.mine()) throw new Error('Another review started. Wait until it is done, or stop it.');
  await setTier(ctx, bead, o.tier);

  const run = randomUUID();
  const folder = codeFolder(ctx.env, id, run);
  mkdirSync(path.dirname(codeRoot(ctx.env)), { recursive: true });
  ensurePrivateDir(codeRoot(ctx.env));
  const now = () => new Date().toISOString();
  const state: RunFile = { run, state: 'running', tier: o.tier, head: range.to, startedAt: now(), specialists: TIERS[o.tier].specialists.map((key) => ({ key, state: 'waiting' })), usd: 0, pid: process.pid, at: now(), agents: [] };
  dropStop(trackerDir, id);
  writeRun(trackerDir, id, state);

  const mine = () => lock.mine() && readRunFile(trackerDir, id)?.run === run;
  const end = new AbortController();
  const signal = AbortSignal.any([o.signal, end.signal]);
  /** A write that fails is done again with the next step or beat. */
  const save = () => {
    try {
      if (mine()) writeRun(trackerDir, id, { ...state, at: now() });
      else end.abort(new Stopped('Another review took its place, or the bead was deleted.'));
    } catch {
      // As above.
    }
  };
  const beat = setInterval(save, BEAT_MS);
  const poll = setInterval(() => stopAsked(trackerDir, id, run) && end.abort(new Stopped(STOPPED)), STOP_POLL_MS);
  const limit = setTimeout(() => end.abort(new Error(`It took longer than ${TIERS[o.tier].minutes} minutes`)), TIERS[o.tier].minutes * 60_000);
  try {
    o.onStarted();
    const result = await performReview({
      run, tier: o.tier, startedAt: state.startedAt, repoDir, branch: range.branch, base: range.from, head: range.to, files: diff.files,
      bead: { title: bead.title, story: bead.description ?? '', criteria: bead.acceptance_criteria ?? '' },
      folder, claude, model: modelArgs(ctx.config), env, signal, agentMs: o.agentMs,
      onChange: (p, agents) => {
        Object.assign(state, p, { agents });
        save();
      },
    });
    signal.throwIfAborted();
    if (!mine()) throw new Stopped('Another review took its place, or the bead was deleted.');
    writeResult(trackerDir, id, result);
    return result;
  } catch (e) {
    const why = plainText(e instanceof Error ? e.message : String(e), WHY_MAX) || 'It failed.';
    if (mine()) writeRun(trackerDir, id, { ...state, state: e instanceof Stopped ? 'stopped' : 'failed', why, agents: [], at: now() });
    throw e;
  } finally {
    clearInterval(beat);
    clearInterval(poll);
    clearTimeout(limit);
    dropStop(trackerDir, id);
    try {
      removeFolder(folder);
    } catch (e) {
      ctx.err(`strand: could not remove the folder of the review: ${plainText(e instanceof Error ? e.message : String(e), 200)}`);
    }
  }
}
