// One review at a time for a tracker (ADR 0058): a file that only one process can make, from before the first check of a
// start to the end of the review. Its owner says every few seconds that it lives. One that is dead is taken over.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../core/binding.ts';
import { pidAlive } from '../core/exec.ts';
import { plainText } from '../core/review.ts';
import { BEAT_MS, SILENT_MS, runFiles, type RunFile } from '../core/review-store.ts';
import { stateDir } from '../core/state.ts';
import { cmdlineOf } from '../host/journal.ts';
import { clearStale, lockBusy } from '../host/launch.ts';

type Owner = { token: string; bead: string; pid: number; at: string };

/** A lock with no whole content may still be written by the one that made it. */
const HALF_MS = 5_000;

/**
 * Whether the process that wrote this is there no more. Silence alone proves nothing: after the PC slept, a review that
 * goes on was silent for hours. Then its command line says whether the pid is still that of a review.
 */
export async function ownerGone(o: Pick<Owner, 'pid' | 'at'>, now = Date.now()): Promise<boolean> {
  if (!pidAlive(o.pid)) return true;
  if (now - Date.parse(o.at) <= SILENT_MS) return false;
  return !/\breview"?\s+"?start\b/.test((await cmdlineOf(o.pid)) ?? '');
}

/** The bead with a review that runs now. */
export async function beadInReview(trackerDir: string): Promise<string | undefined> {
  for (const { id, run } of runFiles(trackerDir)) if (run.state === 'running' && !(await ownerGone(run))) return id;
  return undefined;
}

export const isRunGone = async (r: RunFile): Promise<boolean> => r.state === 'running' && (await ownerGone(r));

const lockFile = (trackerDir: string): string => path.join(stateDir(trackerDir, 'reviews'), 'lock');

function ownerOf(text: string): Owner | undefined {
  try {
    const o = JSON.parse(text) as Partial<Owner> | null;
    return typeof o?.token === 'string' && typeof o.bead === 'string' && Number.isSafeInteger(o.pid) && Number.isFinite(Date.parse(String(o.at))) ? (o as Owner) : undefined;
  } catch {
    return undefined;
  }
}

function read(file: string): { text: string; ageMs: number } | undefined {
  try {
    return { text: readFileSync(file, 'utf8'), ageMs: Date.now() - statSync(file).mtimeMs };
  } catch {
    return undefined;
  }
}

export type ReviewLock = { mine: () => boolean; free: () => void };

const busy = (id: string, bead?: string): Error =>
  new Error(bead === id ? 'A review of this bead is running already.' : bead ? `A review of ${plainText(bead, 60)} is running. Wait until it is done, or stop it.` : 'Another review is starting. Wait until it is done, or stop it.');

/** Take the tracker's lock for a review of `id`, or throw which one has it. */
export async function lockReviews(trackerDir: string, id: string): Promise<ReviewLock> {
  const file = lockFile(trackerDir);
  mkdirSync(path.dirname(file), { recursive: true });
  const token = randomUUID();
  const body = () => JSON.stringify({ token, bead: id, pid: process.pid, at: new Date().toISOString() } satisfies Owner);
  for (let tries = 0; ; tries++) {
    try {
      writeFileSync(file, body(), { flag: 'wx', mode: 0o600 });
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' && !lockBusy(e, process.platform)) throw e;
    }
    const there = read(file);
    const owner = there && ownerOf(there.text);
    const dead = !there || (owner ? await ownerGone(owner) : there.ageMs > HALF_MS);
    if (tries > 2 || !dead) throw busy(id, owner?.bead);
    // Only the lock that was judged: one that somebody took meanwhile is put back.
    if (there) clearStale(file, there.text);
  }
  const mine = () => ownerOf(read(file)?.text ?? '')?.token === token;
  const beat = setInterval(() => {
    try {
      if (mine()) writeAtomic(file, body());
    } catch {
      // The next beat does it.
    }
  }, BEAT_MS);
  beat.unref();
  return {
    mine,
    free: () => {
      clearInterval(beat);
      try {
        if (mine()) rmSync(file, { force: true });
      } catch {
        // Our pid is dead soon, and then it is taken over.
      }
    },
  };
}
