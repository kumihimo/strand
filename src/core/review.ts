// Review of a bead's pull request by specialist agents (ADR 0058): the tiers, what each runs and at most costs, and the
// strict reading of what an agent answers. Pure, with no Node imports: the server, the CLI, the TUI and the UI all read
// the tiers from here. What agents say comes from code that others wrote, so all of it is data to be checked and cleaned.

import { sentence } from './names.ts';

export const SPECIALISTS = ['bugs', 'security', 'criteria', 'tests', 'rules'] as const;
export type Specialist = (typeof SPECIALISTS)[number];

export const SPECIALIST_NAMES: Record<Specialist, string> = {
  bugs: 'Bugs',
  security: 'Security',
  criteria: "The bead's criteria",
  tests: 'Tests',
  rules: "The repo's own rules",
};

export const REVIEW_TIERS = ['none', 'standard', 'deep'] as const;
export type ReviewTier = (typeof REVIEW_TIERS)[number];
/** A tier that runs something. */
export type RunTier = Exclude<ReviewTier, 'none'>;

export type TierPlan = {
  name: string;
  specialists: readonly Specialist[];
  /** Findings one specialist may give. More is a bad answer. */
  findings: number;
  /** The whole review, in minutes. */
  minutes: number;
};

/** What each tier runs. This table is the only place that says it. */
export const TIERS: Record<RunTier, TierPlan> = {
  standard: { name: 'Standard', specialists: ['bugs', 'security', 'criteria'], findings: 4, minutes: 30 },
  deep: { name: 'Deep', specialists: SPECIALISTS, findings: 5, minutes: 60 },
};

/** The same in every tier: agents at once, minutes for one agent, and what one may spend, in US dollars at API prices. */
export const CAPS = { atOnce: 3, agentMinutes: 10, specialistUsd: 3, checkUsd: 2 } as const;

export const isRunTier = (v: unknown): v is RunTier => v === 'standard' || v === 'deep';
export const tierName = (t: ReviewTier): string => (t === 'none' ? 'None' : TIERS[t].name);

/** The most a tier can use, the money about so, since Claude Code looks at its limit between two steps of an agent: every specialist finds all it may, nothing is a duplicate, and each is checked. */
export function tierMost(t: RunTier): { agents: number; usd: number } {
  const { specialists, findings } = TIERS[t];
  const checks = specialists.length * findings;
  return { agents: specialists.length + checks, usd: specialists.length * CAPS.specialistUsd + checks * CAPS.checkUsd };
}

const LABEL = 'review:';

/** The bead's tier: its `review:` label. None without one, and with one that names no tier. */
export function tierOf(labels: readonly string[]): ReviewTier {
  const named = labels.filter((l) => l.startsWith(LABEL)).map((l) => l.slice(LABEL.length));
  return named.length === 1 && isRunTier(named[0]) ? named[0] : 'none';
}

export const tierLabel = (t: RunTier): string => `${LABEL}${t}`;
export const isTierLabel = (l: string): boolean => l.startsWith(LABEL);

const list = (words: string[]): string => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);

/** What the engineer is told before a review starts: who looks, how many agents, and that it costs more. */
export function tierLines(t: ReviewTier): string[] {
  if (t === 'none') return ['No agent reviews this bead.'];
  const { specialists, minutes } = TIERS[t];
  const most = tierMost(t);
  return [
    `${specialists.length} specialists: ${list(specialists.map((s) => SPECIALIST_NAMES[s].toLowerCase()))}. Another agent checks each finding.`,
    `At most ${most.agents} agents, about $${most.usd} at API prices and ${minutes} minutes.`,
  ];
}

export const SEVERITIES = ['critical', 'major', 'minor'] as const;
export type Severity = (typeof SEVERITIES)[number];
export const SEVERITY_NAMES: Record<Severity, string> = { critical: 'Critical', major: 'Major', minor: 'Minor' };

/** Characters kept of a finding's texts. */
export const TITLE_MAX = 120;
export const PROBLEM_MAX = 1000;

export type Finding = {
  severity: Severity;
  file: string;
  line: number;
  title: string;
  problem: string;
  /** Who found it: more than one when duplicates were merged. */
  by: Specialist[];
};

/** Why an agent's answer cannot be used. It fails the agent, and so the review. */
export class BadAnswer extends Error {
  constructor(why: string) {
    super(`its answer cannot be used: ${why}`);
    this.name = 'BadAnswer';
  }
}

/**
 * What cannot be seen or changes how the text around it is shown: control characters, bidi controls, characters with no
 * width, blanks that are no space, variation selectors, line separators, lone surrogates and tag characters.
 */
export const UNSEEN = /[\p{Cc}\p{Cf}\p{Cs}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2028\u2029\u2800\u3164\ufe00-\ufe0f\uffa0\u{e0000}-\u{e0fff}]/gu;

/** Text of an agent or a tool as one line of plain text, cut to `max` characters. */
export function plainText(s: string, max: number): string {
  const line = s.slice(0, max * 8).replace(UNSEEN, ' ').replace(/(\p{M}{4})\p{M}+/gu, '$1').replace(/\s+/g, ' ').trim();
  const chars = [...line];
  return chars.length > max ? `${chars.slice(0, max - 1).join('').trimEnd()}…` : line;
}

/** Whether a file name can be shown and named to an agent as it is. */
export const plainName = (name: string): boolean => name !== '' && name.length <= 500 && plainText(name, 500) === name;

function object(v: unknown, keys: readonly string[], what: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new BadAnswer(`${what} is not an object`);
  const extra = Object.keys(v).find((k) => !keys.includes(k));
  if (extra !== undefined) throw new BadAnswer(`${what} has a field that was not asked for`);
  return v as Record<string, unknown>;
}

function text(v: unknown, max: number, what: string): string {
  const t = typeof v === 'string' ? plainText(v, max) : '';
  if (t === '') throw new BadAnswer(`a finding has no ${what}`);
  return t;
}

/** An `@` in the material is shown to agents as this, so that no text can name a file for Claude Code to open. */
export const FULL_AT = '\uff20';

/** The files under review, by name, with the last line a finding can point at. */
export type Lines = ReadonlyMap<string, number>;

/** Undefined when it is whole but points at no reviewed line. */
function checkFinding(v: unknown, by: Specialist[], files: Lines): Finding | undefined {
  const f = object(v, ['severity', 'file', 'line', 'title', 'problem'], 'a finding');
  if (!(SEVERITIES as readonly unknown[]).includes(f.severity)) throw new BadAnswer('a finding has an unknown severity');
  const texts = { title: text(f.title, TITLE_MAX, 'title'), problem: text(f.problem, PROBLEM_MAX, 'problem') };
  if (typeof f.line !== 'number') throw new BadAnswer('a finding has no line');
  if (typeof f.file !== 'string') throw new BadAnswer('a finding has no file');
  const named = f.file;
  const file = files.has(named) ? named : named.replaceAll(FULL_AT, '@');
  const last = files.get(file);
  if (last === undefined || !Number.isSafeInteger(f.line) || f.line < 1 || f.line > Math.max(1, last)) return undefined;
  return { severity: f.severity as Severity, file, line: f.line, ...texts, by };
}

/**
 * A specialist's structured answer, checked. One of another shape is a bad answer. A finding that names no reviewed line,
 * or comes after the `most` that were asked for, is only counted: one slip does not throw the whole review away.
 */
export function checkFindings(answer: unknown, by: Specialist, files: Lines, most: number): { findings: Finding[]; unusable: number } {
  const { findings } = object(answer, ['findings'], 'it');
  if (!Array.isArray(findings)) throw new BadAnswer('it has no list of findings');
  const good = findings.map((f) => checkFinding(f, [by], files)).filter((f) => f !== undefined).slice(0, most);
  return { findings: good, unusable: findings.length - good.length };
}

/** The structured answer of the agent that tried to prove a finding wrong: whether the finding holds. */
export function checkVerdict(answer: unknown): boolean {
  const { verdict, reason } = object(answer, ['verdict', 'reason'], 'it');
  if (verdict !== 'holds' && verdict !== 'wrong') throw new BadAnswer('it has no verdict');
  if (typeof reason !== 'string' || plainText(reason, 200) === '') throw new BadAnswer('it has no reason');
  return verdict === 'holds';
}

/** Two findings are the same only when they are at nearly one place and say it in nearly the same words. */
const NEAR = 1;
/** The share of the longer text's words that the other has too, and how many that must be at least. */
const ALIKE = 0.6;
const WORDS = 5;

const wordsOf = (f: Finding): Set<string> => new Set(`${f.title} ${f.problem}`.toLowerCase().match(/[\p{L}\p{N}_]{3,}/gu) ?? []);

/** In doubt they are two: a duplicate that is shown costs a look, and one that is merged away is lost. */
function same(a: Finding, b: Finding): boolean {
  if (a.file !== b.file || Math.abs(a.line - b.line) > NEAR || a.by.some((s) => b.by.includes(s))) return false;
  const [x, y] = [wordsOf(a), wordsOf(b)];
  const shared = [...x].filter((w) => y.has(w)).length;
  return shared >= WORDS && shared / Math.max(x.size, y.size) >= ALIKE;
}

const rank = (f: Finding): number => SEVERITIES.indexOf(f.severity);

/** The most severe first, then by place. */
export const bySeverity = (a: Finding, b: Finding): number => rank(a) - rank(b) || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0) || a.line - b.line;

/** Findings about one problem, the most severe first. All are kept: when the first is proved wrong, the next may still hold. */
export function mergeFindings(found: readonly Finding[]): Finding[][] {
  const out: Finding[][] = [];
  for (const f of [...found].sort(bySeverity)) {
    const group = out.find((g) => g.every((o) => same(o, f)));
    if (group) group.push(f);
    else out.push([f]);
  }
  return out;
}

/** The one of a group that is shown, with everybody who found what was not proved wrong. */
export const oneOf = (group: readonly Finding[]): Finding => ({ ...group[0]!, by: SPECIALISTS.filter((s) => group.some((f) => f.by.includes(s))) });

/** Something that was not looked at, and why. */
export type LeftOut = { what: string; why: string };

/** A finished review. Written once, when every agent has answered. */
export type ReviewResult = {
  run: string;
  tier: RunTier;
  branch: string;
  /** The commits compared: where the branch left the default branch, and the commit that was reviewed. */
  base: string;
  head: string;
  startedAt: string;
  finishedAt: string;
  findings: Finding[];
  /** Findings that were proved wrong, and duplicates that were merged into another. */
  filtered: number;
  merged: number;
  /** Findings that named no reviewed line, or were more than was asked for. */
  unusable: number;
  agents: number;
  /** What the agents said they cost, in US dollars at API prices. */
  usd: number;
  /** Specialists that had nothing to go by, and files of the pull request nobody looked at (`more`: how many are not named). */
  skipped: LeftOut[];
  notReviewed: LeftOut[];
  more: number;
  /** The repo's rules were longer than what an agent gets. */
  rulesCut?: true;
  /** Text files of the commit were not there for the agents to look things up in. */
  folderCut?: true;
};

export const STEP_STATES = ['waiting', 'running', 'done', 'skipped'] as const;
export type StepState = (typeof STEP_STATES)[number];

/** A review that runs, or one that ended without a result. */
export type ReviewRun = {
  run: string;
  state: 'running' | 'failed' | 'stopped';
  tier: RunTier;
  head: string;
  startedAt: string;
  specialists: { key: Specialist; state: StepState }[];
  /** The findings that are checked, once the specialists are done. */
  checks?: { done: number; total: number };
  /** What the agents that ended said they cost, in US dollars at API prices. */
  usd: number;
  /** Why it failed or stopped. */
  why?: string;
};

/** What everything that shows a review gets. */
export type ReviewView = {
  tier: ReviewTier;
  run?: ReviewRun;
  /** The last review that finished. */
  result?: ReviewResult;
  /** The commit a review started now would look at. */
  head?: string;
  /** Why none can start now. */
  blocked?: string;
};

/** The reason of a review that the engineer stopped. */
export const STOPPED = 'Stopped.';
export const NO_REVIEW_RUNS = 'No review of this bead is running.';

export const shortSha = (sha: string): string => sha.slice(0, 8);

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** How far a review is, as one line that a screen reader can say. */
export function progressLine(r: ReviewRun): string {
  if (r.checks) return `Checking findings: ${r.checks.done} of ${r.checks.total} done.`;
  const all = r.specialists.filter((s) => s.state !== 'skipped');
  return `Specialists at work: ${all.filter((s) => s.state === 'done').length} of ${all.length} done.`;
}

/** The share of a review that is done, 0 to 100. The specialists are the first half. */
export function progressPercent(r: ReviewRun): number {
  if (r.checks) return 50 + Math.round((50 * r.checks.done) / Math.max(1, r.checks.total));
  const all = r.specialists.filter((s) => s.state !== 'skipped');
  return Math.round((50 * all.filter((s) => s.state === 'done').length) / Math.max(1, all.length));
}

/** What a finished review found, in one line. A clean one that did not see everything says so. */
export function resultLine(r: ReviewResult): string {
  const n = r.findings.length;
  if (n > 0) return `${count(n, 'finding')}.`;
  if (r.unusable > 0) return 'No findings that can be used.';
  return r.notReviewed.length + r.skipped.length > 0 ? 'No findings in what was reviewed.' : 'No findings.';
}

/** What was filtered out, and what the review took. */
export function takenLine(r: ReviewResult): string {
  const usd = r.usd > 0 ? `, about $${r.usd.toFixed(2)} at API prices` : '';
  return `${count(r.filtered, 'finding')} filtered out as wrong, ${count(r.merged, 'duplicate')} merged. ${tierName(r.tier)}, ${count(r.agents, 'agent')}${usd}.`;
}

export const olderLine = (r: ReviewResult): string => `This reviewed an older commit, ${shortSha(r.head)}. The pull request has changed since.`;

/** Whether the bead has moved on from what was reviewed. */
export const isOlder = (v: Pick<ReviewView, 'head' | 'result'>): boolean => v.head !== undefined && v.result !== undefined && v.head !== v.result.head;

/** The place of a finding, as it is written everywhere. */
export const placeOf = (f: Pick<Finding, 'file' | 'line'>): string => `${f.file}:${f.line}`;

export const leftOutLines = (r: ReviewResult): string[] => [
  ...r.skipped.map((s) => `Skipped: ${s.what.toLowerCase()}, ${s.why}.`),
  ...r.notReviewed.map((s) => `Not reviewed: ${s.what}, ${s.why}.`),
  ...(r.unusable > 0 ? [`${count(r.unusable, 'finding')} could not be used: ${r.unusable === 1 ? 'it names' : 'they name'} no reviewed line, or ${r.unusable === 1 ? 'is' : 'are'} more than was asked for.`] : []),
  ...(r.rulesCut ? ["The repo's rules are too long: the agent got only the first part."] : []),
  ...(r.folderCut ? ['Some files of the repo were not there for the agents to look things up in: too large, too many, or with a name that cannot be used.'] : []),
  ...(r.more > 0 ? [`Not reviewed: ${count(r.more, 'more file')}.`] : []),
];

/** Why the last review has no result. The engineer's own stop needs no reason. */
export const endedLine = (r: ReviewRun): string => `The last review ${r.state === 'failed' ? 'failed' : 'was stopped'}.${r.why && r.why !== STOPPED ? ` ${sentence(r.why)}` : ''} It has no result.${r.usd > 0 ? ` The agents that ended cost about $${r.usd.toFixed(2)} at API prices.` : ''}`;

/** What a specialist of a running review is at. */
export const STEP_NAMES: Readonly<Record<ReviewRun['specialists'][number]['state'], string>> = { waiting: 'Waiting', running: 'At work', done: 'Done', skipped: 'Skipped' };

/** A review as lines of text, for the command line and the text UI. */
export function reviewLines(v: ReviewView): string[] {
  const out = [`Tier: ${tierName(v.tier)}`, ...tierLines(v.tier)];
  const { run, result } = v;
  if (run?.state === 'running') out.push('', `A ${tierName(run.tier)} review of commit ${shortSha(run.head)} is running. ${progressLine(run)}`, ...run.specialists.map((s) => `  ${SPECIALIST_NAMES[s.key]}: ${STEP_NAMES[s.state]}`));
  else if (run) out.push('', endedLine(run));
  if (result && run?.state !== 'running') {
    out.push('', `${run ? 'The last finished review' : 'Review'} of commit ${shortSha(result.head)}, ${result.finishedAt.slice(0, 16).replace('T', ' ')} UTC`);
    if (isOlder(v)) out.push(olderLine(result));
    out.push(resultLine(result), takenLine(result), ...leftOutLines(result));
    for (const f of result.findings) out.push('', `${SEVERITY_NAMES[f.severity]}: ${f.title}`, `  ${placeOf(f)}  (${f.by.map((s) => SPECIALIST_NAMES[s]).join(', ')})`, `  ${f.problem}`);
  } else if (!run) out.push('', 'No review yet.');
  if (v.blocked) out.push('', v.blocked);
  return out;
}
