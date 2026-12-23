// The reviews of the beads on disk (ADR 0058), in the tracker's private folder: `.strand/reviews/<bead>.json` is the last
// review that finished, written once when it is whole. `<bead>.run.json` is the one that runs, or ended without a result.
// `<bead>.stop` asks the process that runs it to stop. All are read back as strictly as an agent's answer.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeAtomic } from './binding.ts';
import { pidAlive } from './exec.ts';
import { SESSION_ID } from './naming.ts';
import {
  PROBLEM_MAX, SEVERITIES, SPECIALISTS, STEP_STATES, TITLE_MAX, isRunTier, plainName, plainText,
  type Finding, type LeftOut, type ReviewResult, type ReviewRun,
} from './review.ts';
import { assertSafeSegment, removeState, stateDir, stateEntries } from './state.ts';

const SUB = 'reviews';
const RUN = '.run.json';
const STOP = '.stop';

/** The process that runs a review says so this often. One that was silent for this long may be gone, with its pid in other hands. */
export const BEAT_MS = 5_000;
export const SILENT_MS = 60_000;
export const WHY_MAX = 300;

/** A running review as its own process writes it: with the processes that must not outlive it. */
export type RunFile = ReviewRun & { pid: number; at: string; agents: { pid: number; session: string }[] };

type Fields = Record<string, unknown>;

function read(file: string): Fields | undefined {
  try {
    const v: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Fields) : undefined;
  } catch {
    return undefined;
  }
}

const time = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) && Number.isFinite(Date.parse(v));
const sha = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{40,64}$/.test(v);
const amount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const plain = (v: unknown, max: number): v is string => typeof v === 'string' && v !== '' && plainText(v, max) === v;
const oneOf = (v: unknown, all: readonly string[]): boolean => (all as readonly unknown[]).includes(v);
const fields = (v: unknown): Fields => (typeof v === 'object' && v !== null ? (v as Fields) : {});
const every = (v: unknown, ok: (x: Fields) => boolean): boolean => Array.isArray(v) && v.every((x) => ok(fields(x)));

const isFinding = (f: Fields): boolean =>
  oneOf(f.severity, SEVERITIES) && typeof f.file === 'string' && plainName(f.file) && amount(f.line) && f.line > 0 &&
  plain(f.title, TITLE_MAX) && plain(f.problem, PROBLEM_MAX) && Array.isArray(f.by) && f.by.length > 0 && f.by.every((b) => oneOf(b, SPECIALISTS));
const isLeftOut = (l: Fields): boolean => plain(l.what, 500) && plain(l.why, WHY_MAX);

function resultOf(v: Fields | undefined): ReviewResult | undefined {
  if (!v) return undefined;
  const { run, tier, branch, base, head, startedAt, finishedAt, findings, filtered, merged, unusable, agents, usd, skipped, notReviewed, more, rulesCut, folderCut } = v;
  const ok =
    typeof run === 'string' && SESSION_ID.test(run) && isRunTier(tier) && plain(branch, 500) && sha(base) && sha(head) && time(startedAt) && time(finishedAt) &&
    amount(filtered) && amount(merged) && amount(unusable) && amount(agents) && amount(more) && typeof usd === 'number' && usd >= 0 &&
    every(findings, isFinding) && every(skipped, isLeftOut) && every(notReviewed, isLeftOut);
  if (!ok) return undefined;
  return { run, tier, branch, base, head, startedAt, finishedAt, findings: findings as Finding[], filtered, merged, unusable, agents, usd, skipped: skipped as LeftOut[], notReviewed: notReviewed as LeftOut[], more, ...(rulesCut === true ? { rulesCut } : {}), ...(folderCut === true ? { folderCut } : {}) } as ReviewResult;
}

function runOf(v: Fields | undefined): RunFile | undefined {
  if (!v) return undefined;
  const { run, state, tier, head, startedAt, specialists, checks, usd, why, pid, at, agents } = v;
  const ok =
    typeof run === 'string' && SESSION_ID.test(run) && oneOf(state, ['running', 'failed', 'stopped']) && isRunTier(tier) && sha(head) && time(startedAt) && time(at) && amount(pid) &&
    every(specialists, (s) => oneOf(s.key, SPECIALISTS) && oneOf(s.state, STEP_STATES)) &&
    (checks === undefined || (amount(fields(checks).done) && amount(fields(checks).total))) &&
    typeof usd === 'number' && usd >= 0 &&
    (why === undefined || plain(why, WHY_MAX)) &&
    every(agents, (a) => amount(a.pid) && typeof a.session === 'string' && SESSION_ID.test(a.session));
  if (!ok) return undefined;
  return { run, state, tier, head, startedAt, specialists, usd, ...(checks === undefined ? {} : { checks }), ...(why === undefined ? {} : { why }), pid, at, agents } as RunFile;
}

function fileOf(trackerDir: string, id: string, end: string): string {
  assertSafeSegment(id, 'bead id');
  return join(stateDir(trackerDir, SUB), `${id}${end}`);
}

function write(trackerDir: string, id: string, end: string, text: string): void {
  const file = fileOf(trackerDir, id, end);
  mkdirSync(stateDir(trackerDir, SUB), { recursive: true });
  writeAtomic(file, text);
}

export const readResult = (trackerDir: string, id: string): ReviewResult | undefined => resultOf(read(fileOf(trackerDir, id, '.json')));
export const readRunFile = (trackerDir: string, id: string): RunFile | undefined => runOf(read(fileOf(trackerDir, id, RUN)));

/** Whether the process of a review that says it runs is there no more, as far as its pid says it (`ownerGone` says more). */
export const isGone = (r: RunFile): boolean => r.state === 'running' && !pidAlive(r.pid);

/** The review that runs or ended without a result, as everybody sees it. One whose process is gone was stopped. */
export function readRun(trackerDir: string, id: string): ReviewRun | undefined {
  const r = readRunFile(trackerDir, id);
  if (!r) return undefined;
  return seenRun(r, isGone(r));
}

export const ENDED = 'Strand ended before it was done.';

/** A run without what is only for its processes. */
export function seenRun(r: RunFile, gone: boolean): ReviewRun {
  const { pid: _, at: __, agents: ___, ...run } = r;
  return gone ? { ...run, state: 'stopped', why: ENDED } : run;
}

export const writeRun = (trackerDir: string, id: string, r: RunFile): void => write(trackerDir, id, RUN, JSON.stringify(r) + '\n');

/** A finished review takes the place of the last one, and nothing runs any more. */
export function writeResult(trackerDir: string, id: string, r: ReviewResult): void {
  write(trackerDir, id, '.json', JSON.stringify(r) + '\n');
  removeState(trackerDir, SUB, `${id}${RUN}`);
}

/** The beads with a review that runs, or did when its process ended. */
export function runFiles(trackerDir: string): { id: string; run: RunFile }[] {
  return stateEntries(trackerDir, SUB).flatMap(({ name }) => {
    if (!name.endsWith(RUN)) return [];
    const id = name.slice(0, -RUN.length);
    const run = readRunFile(trackerDir, id);
    return run ? [{ id, run }] : [];
  });
}

/** Ask the process that runs the bead's review to stop. False when none runs. */
export function askStop(trackerDir: string, id: string): boolean {
  const r = readRunFile(trackerDir, id);
  if (!r || r.state !== 'running' || isGone(r)) return false;
  write(trackerDir, id, STOP, r.run);
  return true;
}

export function stopAsked(trackerDir: string, id: string, run: string): boolean {
  const file = fileOf(trackerDir, id, STOP);
  try {
    return existsSync(file) && readFileSync(file, 'utf8') === run;
  } catch {
    return false;
  }
}

export const dropStop = (trackerDir: string, id: string): void => removeState(trackerDir, SUB, `${id}${STOP}`);

/** The bead is gone. A review that still runs finds no file of its own and ends. Never throws, since that has happened. */
export function forgetReview(trackerDir: string, id: string): void {
  try {
    assertSafeSegment(id, 'bead id');
    for (const end of ['.json', RUN, STOP]) removeState(trackerDir, SUB, `${id}${end}`);
  } catch {
    // What stays is small, and no bead shows it.
  }
}

/** A review of a bead that runs now. */
export const runningReview = (trackerDir: string): string | undefined => runFiles(trackerDir).find((r) => r.run.state === 'running' && !isGone(r.run))?.id;
