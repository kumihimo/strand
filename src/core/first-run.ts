// Whether Strand has been used here before, for the way branches are made when nobody chose one (ADR 0056). It only looks:
// the hooks ask it on every call. When it cannot tell, the answer is yes, so nothing of someone's work changes.
import { lstatSync, statSync } from 'node:fs';
import type path from 'node:path';
import { LEGACY_STATE_DIR } from './state.ts';

/** False only when the disk says that nothing is there. A folder that is closed or away may hold someone's work. */
function maybeThere(file: string): boolean {
  try {
    lstatSync(file); // a link counts also when what it leads to is away
    return true;
  } catch (e) {
    return !['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '');
  }
}

/** A tracker with beads, or with sessions from before the rename. `.strand` is no sign: a hook makes it where there is no tracker yet. */
export function usedTracker(dir: string, p: typeof path.posix): boolean {
  return maybeThere(p.join(dir, '.beads')) || maybeThere(p.join(dir, LEGACY_STATE_DIR));
}

/** What the app leaves beside `config.json` once it has run: its queue, its session host, a dev app's own, and tools it installed. */
const LEFT_BY_THE_APP = ['queue.json', 'host.json', 'run', 'dev', 'tools'];

export type Traces = {
  configFile: string;
  /** `config.json` from before the rename to Strand. */
  legacyConfigFile?: string;
  /** Every folder a tracker could be in without a config file. */
  trackers: string[];
  /** The workspace the environment names. */
  workspace?: string;
  p: typeof path.posix;
};

/** Nothing here shows that Strand was used before. */
export function neverUsed({ configFile, legacyConfigFile, trackers, workspace, p }: Traces): boolean {
  if (maybeThere(configFile) || (legacyConfigFile !== undefined && maybeThere(legacyConfigFile))) return false;
  if (trackers.some((d) => usedTracker(d, p))) return false;
  const dir = p.dirname(configFile);
  // The tracker's ignore file is written before its beads, which may have failed then.
  if ([...LEFT_BY_THE_APP, p.join('tracker', '.gitignore')].some((f) => maybeThere(p.join(dir, f)))) return false;
  // A workspace on a drive that is away: its tracker cannot be seen.
  return workspace === undefined || statSync(workspace, { throwIfNoEntry: false })?.isDirectory() === true;
}
