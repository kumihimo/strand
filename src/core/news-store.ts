// The news of a bead's pull request on disk (ADR 0057), beside the session index, since the hooks tell it too:
// `.strand/news/<bead>.json` is what waits to be told, and stays beside it as `.taken` while somebody tells it.
// `.strand/news-seen/<bead>.json` is what was news already, so that nothing is told twice after a restart. They go when the
// bead is closed.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { hasBinding, readBinding, retryRename, writeAtomic } from './binding.ts';
import { MAX_NAMES, isPlainLink, mergeNews, newsReady, passed, pullNumber, safeCheckName, type News } from './news.ts';
import { assertSafeSegment, removeState, stateDir, stateEntries } from './state.ts';

const NEWS = 'news';
const SEEN = 'news-seen';

/** What was news already: the reviews and comments by key (absent until they were first read), and the commits whose failed CI was. */
export type Seen = { pull: string; remarks?: string[]; commits: string[] };

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

function read(path: string): Record<string, unknown> | undefined {
  try {
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

const time = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

/** The news in a file, read as strictly as what a forge says: every part must be one that Strand could have written. */
function newsOf(path: string): News | undefined {
  const v = read(path);
  if (!v) return undefined;
  const { pull, parent, link, checks, remarks } = v as Record<keyof News, unknown>;
  if (typeof pull !== 'string' || pullNumber(pull) === undefined) return undefined;
  if (link !== undefined && !(typeof link === 'string' && isPlainLink(link))) return undefined;
  if (parent !== undefined && typeof parent !== 'string') return undefined;
  const out: News = { pull, ...(parent === undefined ? {} : { parent }), ...(link === undefined ? {} : { link }) };
  if (checks !== undefined) {
    const { sha, names, more, since, done } = (checks ?? {}) as Record<string, unknown>;
    if (typeof sha !== 'string' || !time(since) || typeof done !== 'boolean' || !Number.isSafeInteger(more) || (more as number) < 0) return undefined;
    if (!strings(names) || names.length > MAX_NAMES || names.some((n) => safeCheckName(n, () => false) !== n)) return undefined;
    out.checks = { sha, names, more: more as number, since, done };
  }
  if (remarks !== undefined) {
    const { keys, since, last } = (remarks ?? {}) as Record<string, unknown>;
    if (!strings(keys) || keys.length === 0 || keys.some((k) => !/^[rlc]\d+$/.test(k)) || !time(since) || !time(last)) return undefined;
    out.remarks = { keys, since, last };
  }
  return out.checks || out.remarks ? out : undefined;
}

const fileOf = (trackerDir: string, sub: string, id: string): string => {
  assertSafeSegment(id, 'bead id');
  return join(stateDir(trackerDir, sub), `${id}.json`);
};

function write(trackerDir: string, sub: string, id: string, v: object): void {
  const file = fileOf(trackerDir, sub, id);
  mkdirSync(stateDir(trackerDir, sub), { recursive: true });
  writeAtomic(file, JSON.stringify(v) + '\n');
}

const idsOf = (trackerDir: string, sub: string): string[] =>
  stateEntries(trackerDir, sub).flatMap(({ name }) => (name.endsWith('.json') ? [name.slice(0, -'.json'.length)] : []));

export const readNews = (trackerDir: string, id: string): News | undefined => newsOf(fileOf(trackerDir, NEWS, id));

/** The news that waits, by bead. */
export function allNews(trackerDir: string): Map<string, News> {
  return new Map(idsOf(trackerDir, NEWS).flatMap((id) => {
    const news = readNews(trackerDir, id);
    return news ? [[id, news] as const] : [];
  }));
}

/** News that somebody is telling. Its file stays until it is told, so a crash in between does not lose it. */
export type Taken = { news: News; file: string };

/** Taken news that is this old was never told: no hook runs this long, and no call to the session host does. */
const LEFT_MS = 60_000;
const TAKEN = /^(.+)\.json\.(\d+)\.[0-9a-f]+\.taken$/;

/** Take the bead's file out of the way of everybody else, whatever is in it. The rename decides between two at once. */
function claim(file: string, now: number): string | undefined {
  const mine = `${file}.${now}.${randomBytes(4).toString('hex')}.taken`;
  try {
    retryRename(file, mine);
    return mine;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
}

const drop = (file: string): void => rmSync(file, { force: true, maxRetries: 5, retryDelay: 20 });

/**
 * Take the news of a bead: whoever takes it tells it, and nobody else can (the app and a hook may want it at once). With
 * `now`, only news that is ready. Then `toldNews`, or `returnNews` when it could not be told.
 */
export function takeNews(trackerDir: string, id: string, now?: number): Taken | undefined {
  const path = fileOf(trackerDir, NEWS, id);
  if (now !== undefined) {
    const news = newsOf(path);
    if (!news || !newsReady(news, now)) return undefined;
  }
  const file = claim(path, now ?? Date.now());
  if (file === undefined) return undefined;
  const news = newsOf(file);
  if (news) return { file, news };
  drop(file);
  return undefined;
}

export const toldNews = (taken: Taken): void => drop(taken.file);

/**
 * Change what waits: `change` gets it and gives what shall wait. The old file goes only once the new one is there. When
 * that cannot be written, the old one is put back.
 */
export function changeNews(trackerDir: string, id: string, change: (waiting: News | undefined) => News | undefined): void {
  const path = fileOf(trackerDir, NEWS, id);
  const old = claim(path, Date.now());
  try {
    const next = change(old === undefined ? undefined : newsOf(old));
    if (next) write(trackerDir, NEWS, id, next);
  } catch (e) {
    // Else recoverNews finds it.
    if (old && !existsSync(path)) retryRename(old, path);
    throw e;
  }
  if (old) drop(old);
}

/** Add to the news that waits. */
export const addNews = (trackerDir: string, id: string, news: News): void => changeNews(trackerDir, id, (old) => mergeNews(old, news));

/** Put back what was taken and could not be told, under anything that came since. */
export function returnNews(trackerDir: string, id: string, taken: Taken): void {
  changeNews(trackerDir, id, (since) => (since ? mergeNews(taken.news, since) : taken.news));
  drop(taken.file);
}

/** Put back what somebody took and never told: a crash, or a hook that ran out of time. It may have been told after all. */
export function recoverNews(trackerDir: string, now: number): void {
  for (const { name, path } of stateEntries(trackerDir, NEWS)) {
    const m = TAKEN.exec(name);
    if (!m || !passed(Number(m[2]), LEFT_MS, now)) continue;
    const news = newsOf(path);
    if (news) returnNews(trackerDir, m[1]!, { news, file: path });
    else drop(path);
  }
}

/**
 * What a session works on: its binding says, also that it works nothing. The index says only for a session that has no
 * binding file. The app and the hooks both go by this.
 */
export function worksOn(trackerDir: string, e: { sessionId: string; beadId?: string }): { bead?: string; epic?: string } {
  if (!hasBinding(trackerDir, e.sessionId)) return e.beadId === undefined ? {} : { bead: e.beadId };
  const b = readBinding(trackerDir, e.sessionId);
  return { ...(b.bead ? { bead: b.bead } : {}), ...(b.epic ? { epic: b.epic } : {}) };
}

export function readSeen(trackerDir: string, id: string): Seen | undefined {
  const v = read(fileOf(trackerDir, SEEN, id)) as Seen | undefined;
  return v && typeof v.pull === 'string' && (v.remarks === undefined || strings(v.remarks)) && strings(v.commits) ? v : undefined;
}

export const writeSeen = (trackerDir: string, id: string, seen: Seen): void => write(trackerDir, SEEN, id, seen);

/** The beads with a file here. */
export const beadsWithNews = (trackerDir: string): string[] => [...new Set([...idsOf(trackerDir, NEWS), ...idsOf(trackerDir, SEEN)])];

/** Nothing that waits is news any more. With `seen`, what was news already is forgotten too: the bead or its pull request is gone for good. */
export function forgetNews(trackerDir: string, id: string, seen = false): void {
  assertSafeSegment(id, 'bead id');
  for (const { name } of stateEntries(trackerDir, NEWS)) if (TAKEN.exec(name)?.[1] === id) removeState(trackerDir, NEWS, name);
  for (const sub of seen ? [NEWS, SEEN] : [NEWS]) removeState(trackerDir, sub, `${id}.json`);
}
