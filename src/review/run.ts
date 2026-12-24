// The course of one review (ADR 0058): the specialists apart from each other, then for each finding an agent that tries to
// prove it wrong. All of them must answer well: the first that does not ends the review, and nothing of it is a result.
import { randomBytes, randomUUID } from 'node:crypto';
import { OutputLimitError } from '../core/exec.ts';
import type { DiffFile, DiffLimits } from '../core/diff.ts';
import {
  CAPS, SPECIALIST_NAMES, TIERS, bySeverity, checkFindings, checkVerdict, mergeFindings, oneOf, plainName, plainText,
  type Finding, type LeftOut, type ReviewResult, type ReviewRun, type RunTier, type Specialist,
} from '../core/review.ts';
import { killTree } from '../host/kill.ts';
import { AgentError, runAgent } from './agent.ts';
import { repoRules, writeFolder } from './folder.ts';
import { VERDICT_SCHEMA, checkPrompt, findingsSchema, specialistPrompt, type Material } from './prompts.ts';

/** What a review reads at most. A larger pull request is refused: agents that see half of it would call it clean. */
export const REVIEW_LIMITS: DiffLimits = {
  output: 8_000_000, files: 1000, shownFiles: 300, lines: 12_000, chars: 500_000, fileLines: 3000, fileChars: 150_000, lineChars: 5000,
};

const LEFT_OUT_MAX = 50;

/** The review was ended on purpose. `message` says by what. */
export class Stopped extends Error {}

export type Job = {
  run: string;
  tier: RunTier;
  startedAt: string;
  repoDir: string;
  branch: string;
  base: string;
  head: string;
  files: DiffFile[];
  bead: { title: string; story: string; criteria: string };
  /** Where the code goes for the agents. Made here, removed by the caller. */
  folder: string;
  claude: string;
  model: readonly string[];
  env: Record<string, string>;
  signal: AbortSignal;
  /** Told of each step, and of the agents that run. */
  onChange: (p: Pick<ReviewRun, 'specialists' | 'checks' | 'usd'>, agents: { pid: number; session: string }[]) => void;
  /** Tests make these short. */
  agentMs?: number;
};

/** The last line a finding can name in a file that is not in the folder as text: of the new side, or of a deleted file the old. */
export function lastLine(f: DiffFile): number {
  const at = f.status === 'deleted' ? 1 : 3;
  return [...(f.patch ?? '').matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)].reduce((n, m) => Math.max(n, Number(m[at]) + Number(m[at + 1] ?? 1) - 1), 1);
}

/** The files that agents can look at, and those they cannot. */
export function reviewable(files: readonly DiffFile[]): { seen: DiffFile[]; left: LeftOut[] } {
  const left: LeftOut[] = [];
  const seen = files.filter((f) => {
    const why = !plainName(f.path) ? 'its name has characters that cannot be shown' : f.binary ? 'not text' : f.tooLarge ? 'too large' : undefined;
    if (why) left.push({ what: plainText(f.path, 200) || 'a file', why });
    return !why;
  });
  return { seen, left };
}

const fileLine = (f: DiffFile): string => `${f.path} (${f.status}${f.from ? ` from ${plainText(f.from, 500)}` : ''}, +${f.added ?? 0} -${f.removed ?? 0})`;

/** Run `work` on each item, at most `n` at once, in order. The first error ends it, once those that run are over. */
async function pool<T>(items: readonly T[], n: number, work: (item: T, i: number) => Promise<void>, fail: (e: unknown) => void): Promise<void> {
  let next = 0;
  let error: { e: unknown } | undefined;
  const lane = async () => {
    while (next < items.length && !error) {
      const i = next++;
      try {
        await work(items[i]!, i);
      } catch (e) {
        error ??= { e };
        fail(e);
      }
    }
  };
  await Promise.all(Array.from({ length: n }, lane));
  if (error) throw error.e;
}

export async function performReview(j: Job): Promise<ReviewResult> {
  const plan = TIERS[j.tier];
  const { seen, left } = reviewable(j.files);
  if (seen.length === 0) throw new Error('No file of this pull request can be read by an agent.');
  const paths = seen.map((f) => f.path);
  const { lines: inFolder, partial } = await writeFolder(j.repoDir, j.head, j.folder, seen.filter((f) => f.status !== 'deleted').map((f) => f.path), j.signal);
  const lines = new Map(seen.map((f) => [f.path, inFolder.get(f.path) ?? lastLine(f)]));

  const change: Material[] = [
    { name: 'the list of files', text: seen.map(fileLine).join('\n') },
    { name: 'what the pull request changes', text: seen.map((f) => f.patch ?? '').join('') },
  ];
  const own: Partial<Record<Specialist, Material[]>> = {};
  const skipped: LeftOut[] = [];
  if (plan.specialists.includes('criteria')) {
    if (j.bead.criteria.trim()) own.criteria = [{ name: "the bead's title and story", text: `${j.bead.title}\n\n${j.bead.story}` }, { name: "the bead's criteria", text: j.bead.criteria }];
    else skipped.push({ what: SPECIALIST_NAMES.criteria, why: 'the bead has none' });
  }
  let rulesCut = false;
  if (plan.specialists.includes('rules')) {
    const { rules, cut } = await repoRules(j.repoDir, j.base, paths);
    rulesCut = cut;
    if (rules.length > 0) own.rules = rules.map((r) => ({ name: `the repo's rules in ${r.name}`, text: r.text }));
    else skipped.push({ what: SPECIALIST_NAMES.rules, why: 'the repo has no AGENTS.md, CLAUDE.md or CONTRIBUTING.md' });
  }
  const skips = (s: Specialist) => (s === 'criteria' || s === 'rules') && !own[s];

  const steps: ReviewRun['specialists'] = plan.specialists.map((key) => ({ key, state: skips(key) ? 'skipped' : 'waiting' }));
  let checks: ReviewRun['checks'];
  const alive = new Map<string, number>();
  let started = 0;
  let usd = 0;
  const cents = () => Math.round(usd * 100) / 100;
  const tell = () => j.onChange({ specialists: steps, usd: cents(), ...(checks ? { checks } : {}) }, [...alive].map(([session, pid]) => ({ session, pid })));

  // Whatever ends the review ends its agents, and it is not over before they are.
  const failed = new AbortController();
  const signal = AbortSignal.any([j.signal, failed.signal]);
  const killAll = async () => void (await Promise.all([...alive.values()].map((pid) => killTree(pid))));
  signal.addEventListener('abort', () => void killAll(), { once: true });

  const ask = async <T>(who: string, prompt: string, schema: string, most: number, check: (answer: unknown) => T): Promise<T> => {
    signal.throwIfAborted();
    const session = randomUUID();
    started++;
    try {
      const r = await runAgent({ prompt, schema, usd: most, session }, {
        claude: j.claude, model: j.model, env: j.env, folder: j.folder, ms: j.agentMs ?? CAPS.agentMinutes * 60_000,
        onSpawn: (pid) => {
          alive.set(session, pid);
          tell();
        },
      });
      alive.delete(session);
      usd += r.usd;
      tell();
      return check(r.answer);
    } catch (e) {
      if (e instanceof AgentError) {
        usd += e.usd;
        tell();
      }
      const m = e instanceof Error ? e.message : String(e);
      const why = e instanceof OutputLimitError ? 'its answer is too long' : /did not answer within/.test(m) ? 'it took too long' : undefined;
      // With one of these it was told before the process is gone, so the process stays on the list.
      if (why === undefined) alive.delete(session);
      signal.throwIfAborted();
      throw new Error(`${who} failed: ${plainText(why ?? m, 220)}`);
    }
  };
  const mark = () => randomBytes(16).toString('hex');
  const stop = (e: unknown) => failed.abort(e);

  try {
    tell();
    const schema = findingsSchema(paths, plan.findings);
    const found: Finding[] = [];
    let unusable = 0;
    await pool(steps.filter((s) => s.state !== 'skipped'), CAPS.atOnce, async (step) => {
      step.state = 'running';
      const prompt = specialistPrompt(step.key, plan.findings, [...(own[step.key] ?? []), ...change], mark());
      const got = await ask(`The agent for ${SPECIALIST_NAMES[step.key].toLowerCase()}`, prompt, schema, CAPS.specialistUsd, (a) => checkFindings(a, step.key, lines, plan.findings));
      found.push(...got.findings);
      unusable += got.unusable;
      step.state = 'done';
      tell();
    }, stop);

    const groups = mergeFindings(found);
    const kept: Finding[] = [];
    let filtered = 0;
    checks = { done: 0, total: groups.length };
    tell();
    await pool(groups, CAPS.atOnce, async (group) => {
      const patch = seen.find((s) => s.path === group[0]!.file)!.patch ?? '';
      // The next one of a group is checked only when the one before was wrong. Each finding counts for one check in the caps.
      for (let i = 0; i < group.length; i++) {
        if (await ask('The check of a finding', checkPrompt(group[i]!, patch, mark()), VERDICT_SCHEMA, CAPS.checkUsd, checkVerdict)) {
          kept.push(oneOf(group.slice(i)));
          break;
        }
        filtered++;
      }
      checks!.done++;
      tell();
    }, stop);
    signal.throwIfAborted();
    return {
      run: j.run, tier: j.tier, branch: plainText(j.branch, 500), base: j.base, head: j.head, startedAt: j.startedAt, finishedAt: new Date().toISOString(),
      findings: kept.sort(bySeverity), filtered, merged: found.length - filtered - kept.length, unusable, agents: started, usd: cents(),
      skipped, notReviewed: left.slice(0, LEFT_OUT_MAX), more: Math.max(0, left.length - LEFT_OUT_MAX), ...(rulesCut ? { rulesCut } : {}), ...(partial ? { folderCut: true } : {}),
    };
  } finally {
    await killAll();
  }
}
