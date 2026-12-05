// The per-version copy the packaged session host runs from (RFC 0005 section 7, ADR 0037): the host and its
// sessions outlive the app, so they must not hold files in the install folder that an update replaces, nor run
// from an AppImage mount that goes when the app quits. A checkout has no copy.
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { cp, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pidAlive } from './journal.ts';

/** The file afterPack writes into the packaged app: its presence means "run the host from a copy". */
export const PACKAGED_MARKER = 'packaged';

/** What the host and its sessions load, relative to the app root. */
export const COPY_ENTRIES = [
  'package.json',
  'src',
  'hooks',
  'skills',
  'commands',
  '.claude-plugin',
  'node_modules',
  'vendor/node',
  'vendor/bd',
  'vendor/git',
] as const;

/** Written last into a copy; a copy folder without it is incomplete. */
const COMPLETE = 'complete';
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
/** A copy in progress: `.<version>.<pid>.<8 hex>.tmp`. */
const IN_PROGRESS = /^\.(.+)\.(\d+)\.[0-9a-f]{8}\.tmp$/;

/** The user's local (not roaming) data folder: `%LOCALAPPDATA%`, `$XDG_DATA_HOME` or `~/.local/share`, `~/Library/Application Support`. */
export function localDataDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  if (platform === 'win32') {
    return env.LOCALAPPDATA && path.win32.isAbsolute(env.LOCALAPPDATA) ? env.LOCALAPPDATA : path.win32.join(home, 'AppData', 'Local');
  }
  if (platform === 'darwin') return path.posix.join(home, 'Library', 'Application Support');
  return env.XDG_DATA_HOME && path.posix.isAbsolute(env.XDG_DATA_HOME) ? env.XDG_DATA_HOME : path.posix.join(home, '.local', 'share');
}

/** The folder that holds one copy per version: `<local data dir>/strand/host`. */
export function hostCopiesDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  return p.join(localDataDir(platform, env, home), 'strand', 'host');
}

/** Whether `root` is a packaged app, whose host runs from a copy. */
export function isPackaged(root: string): boolean {
  return existsSync(path.join(root, PACKAGED_MARKER));
}

/** The version in `root`'s package.json; throws unless it is a plain semver, since it names a folder. */
export function rootVersion(root: string): string {
  const v: unknown = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  if (typeof v !== 'string' || !VERSION.test(v)) throw new Error(`the app at ${root} has no usable version in package.json`);
  return v;
}

/** Leave out `node_modules/.bin`: its links are not needed, and making links can need a privilege on Windows. */
const notBin = (src: string): boolean => path.basename(src) !== '.bin' || path.basename(path.dirname(src)) !== 'node_modules';

/**
 * `<base>/<version>`, complete. A complete copy is used as it is. Otherwise `onCopy` is called, every entry is
 * copied into a new folder beside it, `complete` is written last and the folder renamed into place, replacing an
 * incomplete one. The copy is asynchronous: it runs in the cockpit server, and a few hundred MB must not stall it.
 * Rejects when the app lacks an entry, leaving no folder.
 */
export async function ensureHostCopy(o: { root: string; base: string; version: string; onCopy?: () => void }): Promise<string> {
  if (!VERSION.test(o.version)) throw new Error(`not a version: ${o.version}`);
  const dir = path.join(o.base, o.version);
  const done = () => existsSync(path.join(dir, COMPLETE));
  if (done()) return dir;
  for (const e of COPY_ENTRIES) {
    if (!existsSync(path.join(o.root, e))) throw new Error(`the app at ${o.root} has no ${e} to copy for the session host`);
  }
  o.onCopy?.();
  const tmp = path.join(o.base, `.${o.version}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    for (const e of COPY_ENTRIES) await cp(path.join(o.root, e), path.join(tmp, e), { recursive: true, verbatimSymlinks: true, filter: notBin });
    await writeFile(path.join(tmp, COMPLETE), JSON.stringify({ version: o.version, from: o.root, at: new Date().toISOString() }) + '\n');
    // A launcher of another config dir may have finished meanwhile: keep its copy.
    if (done()) return dir;
    await rm(dir, { recursive: true, force: true });
    try {
      await rename(tmp, dir);
    } catch (e) {
      if (done()) return dir;
      throw e;
    }
    return dir;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/**
 * Delete each copy under `base` whose version is not in `keep`, and each copy in progress whose launcher is
 * dead. A copy that cannot go (a process still holds a file there, as Windows enforces) is logged and left for
 * a later prune; this never throws. Returns the names deleted.
 */
export function pruneHostCopies(o: {
  base: string;
  keep: string[];
  log: (m: string) => void;
  pidAlive?: (pid: number) => boolean;
  remove?: (p: string) => void;
}): string[] {
  const remove = o.remove ?? ((p: string) => rmSync(p, { recursive: true, force: true }));
  const alive = o.pidAlive ?? pidAlive;
  let names: string[];
  try {
    names = readdirSync(o.base);
  } catch {
    return [];
  }
  const deleted: string[] = [];
  for (const name of names) {
    const p = path.join(o.base, name);
    if (!isDir(p)) continue;
    const partial = IN_PROGRESS.exec(name);
    if (partial ? alive(Number(partial[2])) : o.keep.includes(name)) continue;
    try {
      remove(p);
      deleted.push(name);
      o.log(`deleted the host copy ${p}`);
    } catch (e) {
      o.log(`could not delete the host copy ${p}: ${(e as Error).message}`);
    }
  }
  return deleted;
}
