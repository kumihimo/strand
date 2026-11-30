// Downloads the tools the packaged app carries into vendor/ (ADR 0031), at packaging time only.
// Usage: node scripts/fetch-vendor.ts [linux-x64|win-x64]   (default: this machine's platform)
// Every download is checked against the SHA256 pinned in vendor/manifest.json; a mismatch or a missing file
// stops the build, and nothing is installed unless every download matched.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/core/exec.ts';
import { vendorPlatform } from '../src/core/vendor.ts';

export const TOOLS = ['node', 'bd', 'git', 'vcredist'] as const;
export type ToolKey = (typeof TOOLS)[number];
export const PLATFORMS = ['linux-x64', 'win-x64'] as const;
export type Platform = (typeof PLATFORMS)[number];

export type Pinned = { url: string; sha256: string };
/**
 * One platform's download: an archive with `files` (the folder's file -> its path in the archive) or a whole
 * `tree`, or a single `file` saved under that name as it is (an installer, never unpacked).
 */
export type Entry = Pinned & { files?: Record<string, string>; tree?: string; check?: string[]; file?: string };
export type Tool = {
  name: string;
  version: string;
  licence: string;
  homepage?: string;
  source?: Record<string, unknown>;
  /** Files fetched beside the archive (a licence the archive lacks), the same on every platform. */
  extras?: (Pinned & { to: string })[];
  /** The only platforms the tool is fetched for; on any other it is skipped. Without it every platform needs a pin. */
  onlyOn?: Platform[];
  platforms: Partial<Record<Platform, Entry>>;
};
export type Manifest = { tools: Partial<Record<ToolKey, Tool>> };

const SHA256 = /^[0-9a-f]{64}$/;

/** A relative path that stays inside its folder ('.' for the folder itself). */
function safePath(p: unknown, what: string): string {
  if (typeof p !== 'string' || p === '' || path.isAbsolute(p) || /^[A-Za-z]:/.test(p) || p.split(/[\\/]/).includes('..')) {
    throw new Error(`manifest: ${what}: path ${JSON.stringify(p)} must be relative and inside its folder`);
  }
  return p;
}

function pinned(x: unknown, what: string): Pinned {
  const o = x as Record<string, unknown>;
  if (typeof o?.url !== 'string' || !o.url.startsWith('https://')) throw new Error(`manifest: ${what}: url must be https`);
  if (typeof o.sha256 !== 'string' || !SHA256.test(o.sha256)) throw new Error(`manifest: ${what}: sha256 must be 64 lower-case hex digits`);
  return { url: o.url, sha256: o.sha256 };
}

/** The manifest, checked: known tools and platforms, https URLs, SHA256 pins and paths that stay in their folder. */
export function parseManifest(text: string): Manifest {
  const raw = JSON.parse(text) as { tools?: Record<string, Record<string, unknown>> };
  if (typeof raw?.tools !== 'object' || raw.tools === null) throw new Error('manifest: no "tools" object');
  const tools: Manifest['tools'] = {};
  for (const [key, t] of Object.entries(raw.tools)) {
    if (!(TOOLS as readonly string[]).includes(key)) throw new Error(`manifest: unknown tool ${key}`);
    for (const f of ['name', 'version', 'licence'] as const) if (typeof t[f] !== 'string') throw new Error(`manifest: ${key}: ${f} must be a string`);
    const extras = ((t.extras ?? []) as Record<string, unknown>[]).map((e, i) => ({ ...pinned(e, `${key} extra ${i}`), to: safePath(e.to, `${key} extra ${i}`) }));
    for (const e of extras) if (e.to === '.') throw new Error(`manifest: ${key}: extra path "." is the folder itself`);
    const platforms: Tool['platforms'] = {};
    for (const [plat, e] of Object.entries((t.platforms ?? {}) as Record<string, Record<string, unknown>>)) {
      if (!(PLATFORMS as readonly string[]).includes(plat)) throw new Error(`manifest: ${key}: unknown platform ${plat}`);
      const what = `${key} ${plat}`;
      const entry: Entry = pinned(e, what);
      const forms = [e.files, e.tree, e.file].filter((x) => x !== undefined).length;
      if (forms !== 1) throw new Error(`manifest: ${what}: give one of files, tree or file`);
      if (e.file !== undefined) {
        entry.file = safePath(e.file, what);
        if (entry.file === '.') throw new Error(`manifest: ${what}: file path "." is the folder itself`);
      } else if (e.files !== undefined) {
        entry.files = {};
        for (const [to, from] of Object.entries(e.files as Record<string, unknown>)) entry.files[safePath(to, what)] = safePath(from, what);
      } else {
        entry.tree = safePath(e.tree, what);
        entry.check = ((e.check ?? []) as unknown[]).map((c) => safePath(c, what));
        if (entry.check.length === 0) throw new Error(`manifest: ${what}: a tree needs a check list`);
      }
      platforms[plat as Platform] = entry;
    }
    let onlyOn: Platform[] | undefined;
    if (t.onlyOn !== undefined) {
      if (!Array.isArray(t.onlyOn) || t.onlyOn.length === 0) throw new Error(`manifest: ${key}: onlyOn must list platforms`);
      for (const p of t.onlyOn) if (!(p in platforms)) throw new Error(`manifest: ${key}: onlyOn names ${String(p)}, which has no pin`);
      onlyOn = t.onlyOn as Platform[];
    }
    tools[key as ToolKey] = {
      name: t.name as string,
      version: t.version as string,
      licence: t.licence as string,
      ...(typeof t.homepage === 'string' ? { homepage: t.homepage } : {}),
      ...(t.source !== undefined ? { source: t.source as Record<string, unknown> } : {}),
      ...(extras.length ? { extras } : {}),
      ...(onlyOn ? { onlyOn } : {}),
      platforms,
    };
  }
  return { tools };
}

export type FetchDeps = {
  download: (url: string) => Promise<Uint8Array>;
  /** Unpack the archive file into the (empty) folder `dest`. */
  extract: (archive: string, dest: string) => Promise<void>;
  log?: (line: string) => void;
};

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const PIN_FILE = '.pin';

/** What a tool folder was fetched from; a folder whose `.pin` says the same is not fetched again. */
function pinOf(platform: Platform, e: Entry, t: Tool): string {
  return JSON.stringify({ platform, sha256: e.sha256, extras: (t.extras ?? []).map((x) => x.sha256) });
}

function expected(e: Entry, t: Tool): string[] {
  const own = e.file ? [e.file] : e.files ? Object.keys(e.files) : (e.check ?? []);
  return [...own, ...(t.extras ?? []).map((x) => x.to)];
}

function upToDate(dir: string, platform: Platform, e: Entry, t: Tool): boolean {
  try {
    return readFileSync(path.join(dir, PIN_FILE), 'utf8') === pinOf(platform, e, t) && expected(e, t).every((f) => existsSync(path.join(dir, f)));
  } catch {
    return false;
  }
}

/**
 * Fetch every tool of the manifest for `platform` into `<vendorDir>/<tool>/`. First every download is made
 * and checked against its pin; only when all match is each tool unpacked, into a staging folder that replaces
 * the tool's folder once its files are all there. Throws, naming the tool, on any failure; the staging
 * folders are always removed, so a tool's folder is either the old one or the complete new one.
 */
export async function fetchVendor(o: FetchDeps & { manifest: Manifest; platform: Platform; vendorDir: string }): Promise<void> {
  const log = o.log ?? (() => {});
  mkdirSync(o.vendorDir, { recursive: true });
  const work = path.join(o.vendorDir, `.fetch-${randomBytes(4).toString('hex')}`);
  mkdirSync(work);
  try {
    const todo: { key: ToolKey; t: Tool; e: Entry; archive: string; extras: { to: string; file: string }[] }[] = [];
    for (const key of TOOLS) {
      const t = o.manifest.tools[key];
      if (!t || (t.onlyOn && !t.onlyOn.includes(o.platform))) continue;
      const e = t.platforms[o.platform];
      if (!e) throw new Error(`${key}: no pin for ${o.platform}`);
      if (upToDate(path.join(o.vendorDir, key), o.platform, e, t)) {
        log(`${key} ${t.version}: already fetched`);
        continue;
      }
      const get = async (p: Pinned, name: string): Promise<string> => {
        let bytes: Uint8Array;
        try {
          bytes = await o.download(p.url);
        } catch (err) {
          throw new Error(`${key}: download of ${p.url} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        const got = sha256(bytes);
        if (got !== p.sha256) throw new Error(`${key}: SHA256 mismatch for ${p.url}: pinned ${p.sha256}, got ${got}`);
        const file = path.join(work, `${key}-${name}`);
        writeFileSync(file, bytes);
        return file;
      };
      log(`${key} ${t.version}: downloading ${e.url}`);
      const archive = await get(e, path.basename(new URL(e.url).pathname));
      const extras = [];
      for (const [i, x] of (t.extras ?? []).entries()) extras.push({ to: x.to, file: await get(x, `extra-${i}`) });
      todo.push({ key, t, e, archive, extras });
    }
    for (const { key, t, e, archive, extras } of todo) {
      const unpacked = path.join(work, `${key}-unpacked`);
      const stage = path.join(work, `${key}-stage`);
      if (e.file) {
        mkdirSync(stage);
        renameSync(archive, path.join(stage, e.file));
      } else if (e.files) {
        mkdirSync(unpacked);
        await o.extract(archive, unpacked);
        mkdirSync(stage);
        for (const [to, from] of Object.entries(e.files)) {
          const src = path.join(unpacked, from);
          if (!existsSync(src)) throw new Error(`${key}: missing file ${from} in ${e.url}`);
          mkdirSync(path.dirname(path.join(stage, to)), { recursive: true });
          renameSync(src, path.join(stage, to));
        }
      } else {
        mkdirSync(unpacked);
        await o.extract(archive, unpacked);
        const tree = path.join(unpacked, e.tree!);
        if (!existsSync(tree)) throw new Error(`${key}: missing file ${e.tree} in ${e.url}`);
        renameSync(tree, stage);
        for (const c of e.check ?? []) if (!existsSync(path.join(stage, c))) throw new Error(`${key}: missing file ${c} in ${e.url}`);
      }
      for (const x of extras) renameSync(x.file, path.join(stage, x.to));
      writeFileSync(path.join(stage, PIN_FILE), pinOf(o.platform, e, t));
      const dest = path.join(o.vendorDir, key);
      rmSync(dest, { recursive: true, force: true });
      renameSync(stage, dest);
      log(`${key} ${t.version}: ${e.file ? 'saved' : 'unpacked'} into ${dest}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Download with redirects followed; a non-2xx answer is an error. */
async function httpDownload(url: string): Promise<Uint8Array> {
  const r = await fetch(url, { redirect: 'follow' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

/** tar for .tar.gz and .tar.xz; a .zip with Windows' bsdtar, or unzip elsewhere. No shell. */
async function systemExtract(archive: string, dest: string): Promise<void> {
  const zip = archive.toLowerCase().endsWith('.zip');
  const [cmd, args] = zip && process.platform !== 'win32' ? ['unzip', ['-q', archive, '-d', dest]] : ['tar', ['-xf', archive, '-C', dest]];
  const r = await run(cmd, args, { timeoutMs: 300_000 });
  if (r.code !== 0) throw new Error(`${cmd} could not unpack ${path.basename(archive)}: ${r.stderr.trim()}`);
}

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

export async function main(
  args: string[],
  deps: Partial<FetchDeps> & { manifest?: Manifest; vendorDir?: string; out?: (l: string) => void; err?: (l: string) => void } = {},
): Promise<number> {
  const out = deps.out ?? ((l: string) => process.stdout.write(l + '\n'));
  const err = deps.err ?? ((l: string) => process.stderr.write(l + '\n'));
  let platform: Platform;
  try {
    const p = args[0] ?? vendorPlatform();
    if (!(PLATFORMS as readonly string[]).includes(p)) throw new Error(`unknown platform ${p}; use ${PLATFORMS.join(' or ')}`);
    platform = p as Platform;
  } catch (e) {
    err(`fetch-vendor: ${e instanceof Error ? e.message : String(e)}`);
    return 2;
  }
  const vendorDir = deps.vendorDir ?? path.join(ROOT, 'vendor');
  try {
    const manifest = deps.manifest ?? parseManifest(readFileSync(path.join(ROOT, 'vendor', 'manifest.json'), 'utf8'));
    await fetchVendor({ manifest, platform, vendorDir, download: deps.download ?? httpDownload, extract: deps.extract ?? systemExtract, log: out });
    return 0;
  } catch (e) {
    err(`fetch-vendor: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
