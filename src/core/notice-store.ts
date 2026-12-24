// What was told on the desktop before, so that nothing is told twice, after a restart either (ADR 0059): one small file
// for each event in `.strand/notified/` of the tracker. Its name is the bead, what happened, and a hash. What was told stays
// told: a file goes only when its bead is gone from the tracker, never for how the bead stands now, which an app with an
// older snapshot, a spec that is half written or a closed bead that opens again would get wrong.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BEAD_ID } from './bead-rules.ts';
import { writeAtomic } from './binding.ts';
import type { NoticeEvent, SWITCH_OF } from './notices.ts';
import { stateDir, stateEntries } from './state.ts';

const SUB = 'notified';
type Switch = (typeof SWITCH_OF)[keyof typeof SWITCH_OF];
/** The first look for this switch is over. A bead's file has a `~` in its name, and this has none. */
const lookedName = (s: Switch): string => `looked-${s}`;
const SENT_BACK = '~sent-back';
const UNANSWERED = '~unanswered';
/** The files of a bead that is gone stay this long: an app with an older snapshot may not know a new one yet. */
const GONE_MS = 30 * 24 * 3_600_000;

const hash = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 12);
const at = (trackerDir: string, name: string) => join(stateDir(trackerDir, SUB), name);

function folder(trackerDir: string): void {
  mkdirSync(stateDir(trackerDir, SUB), { recursive: true });
}

/** Take the event as told. False when it was taken before, by another Strand on this tracker too. */
export function claim(trackerDir: string, e: Pick<NoticeEvent, 'id' | 'what' | 'key'>): boolean {
  if (!BEAD_ID.test(e.id)) return false;
  folder(trackerDir);
  try {
    writeFileSync(at(trackerDir, `${e.id}~${e.what}~${hash(e.key)}`), '', { flag: 'wx' });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
}

/** Whether a whole look was made since this switch was turned on. Before that, what there is is no news. */
export const looked = (trackerDir: string, s: Switch): boolean => existsSync(at(trackerDir, lookedName(s)));

export function setLooked(trackerDir: string, s: Switch, yes: boolean): void {
  if (looked(trackerDir, s) === yes) return;
  if (!yes) return rmSync(at(trackerDir, lookedName(s)), { force: true });
  folder(trackerDir);
  writeFileSync(at(trackerDir, lookedName(s)), '');
}

/** The forge did not say this of the bead when it should have: its first answer is no news. */
const unansweredFile = (trackerDir: string, id: string, what: 'ci' | 'review') => at(trackerDir, `${id}~${what}${UNANSWERED}`);
export const isUnanswered = (trackerDir: string, id: string, what: 'ci' | 'review'): boolean => existsSync(unansweredFile(trackerDir, id, what));

export function setUnanswered(trackerDir: string, id: string, what: 'ci' | 'review', yes: boolean): void {
  if (!BEAD_ID.test(id) || isUnanswered(trackerDir, id, what) === yes) return;
  if (!yes) return rmSync(unansweredFile(trackerDir, id, what), { force: true });
  folder(trackerDir);
  writeFileSync(unansweredFile(trackerDir, id, what), '');
}

/** The parts of a bead's spec that its approval is about, as one short hash. */
export const specHash = (b: { description?: string; design?: string; acceptance_criteria?: string }): string =>
  hash(JSON.stringify([b.description ?? '', b.design ?? '', b.acceptance_criteria ?? '']));

/** The engineer asked for changes to this spec: it waits for approval again once it is another one. */
export function writeSentBack(trackerDir: string, id: string, spec: string): void {
  if (!BEAD_ID.test(id)) return;
  folder(trackerDir);
  writeAtomic(at(trackerDir, `${id}${SENT_BACK}`), `${spec} ${randomUUID()}`);
}

/** The spec that was sent back last, by bead, and which request that was: the same spec may be sent back twice. */
export function sentBack(trackerDir: string): Map<string, { spec: string; request: string }> {
  const out = new Map<string, { spec: string; request: string }>();
  for (const { name, path } of stateEntries(trackerDir, SUB)) {
    if (!name.endsWith(SENT_BACK)) continue;
    const [spec = '', request = ''] = readFileSync(path, 'utf8').split(' ');
    out.set(name.slice(0, -SENT_BACK.length), { spec, request });
  }
  return out;
}

/** Drop the old files of beads that are not in `known`, every bead of the tracker. An empty list says nothing: a tracker has beads. */
export function prune(trackerDir: string, known: { size: number; has(id: string): boolean }, now = Date.now()): void {
  if (known.size === 0) return;
  for (const { name, path } of stateEntries(trackerDir, SUB)) {
    const cut = name.indexOf('~');
    if (cut < 0 || known.has(name.slice(0, cut))) continue;
    const made = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
    if (made !== undefined && now - made > GONE_MS) rmSync(path, { force: true });
  }
}
