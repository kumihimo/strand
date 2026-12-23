// The code of one commit as plain files, for the agents of a review (ADR 0058). Not a checkout: git writes nothing, so no
// hook, filter, attribute, link or submodule of the code runs or leads anywhere. What Claude Code or git would read as
// settings stays out, on top of the flags that turn it off.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DiffError, gitOk } from '../core/diff.ts';
import { UNSEEN } from '../core/review.ts';

export type FolderLimits = { files: number; bytes: number; fileBytes: number };
export const FOLDER_LIMITS: FolderLimits = { files: 20_000, bytes: 150_000_000, fileBytes: 1_000_000 };

/** Bytes and blobs of one `git cat-file`. */
const BATCH = { bytes: 16_000_000, files: 500 };
const LIST_MAX = 60_000_000;

const ENV = { GIT_NO_REPLACE_OBJECTS: '1' };

/**
 * Names that Claude Code, git or the search under Grep and Glob read as settings or instructions, wherever they are. A
 * `.ignore` or an `.rgignore` would hide code from an agent that searches.
 */
const SETTINGS = /^(?:\..*ignore|\.git(?!hub$).*|\.claude.*|\.mcp\.json|claude(?:\.local)?\.md|agents(?:\.override)?\.md|\.agents|\.husky)$/i;
const DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\..*)?$/i;

const isSettings = (name: string): boolean => name.split('/').some((s) => SETTINGS.test(s.normalize('NFKC')));

/** Whether a path of the repo may become a file here: on every platform inside the folder, and nobody's settings. */
export function isPlainFile(name: string): boolean {
  if (name.length > 400) return false;
  return name.split('/').every((s) => s !== '' && s.length <= 200 && !/[\\<>:"|?*\ufffd]/.test(s) && s.search(UNSEEN) < 0 && !/[. ]$/.test(s) && !/~\d/.test(s) && !DEVICE.test(s)) && !isSettings(name);
}

type Blob = { name: string; oid: string; size: number };

function parseTree(out: string): Blob[] {
  return out.split('\0').flatMap((l) => {
    const m = /^(\d{6}) blob ([0-9a-f]{40,64}) +(\d+)\t([^]+)$/.exec(l);
    // A link is a blob too, and a submodule is a commit.
    return m && (m[1] === '100644' || m[1] === '100755') ? [{ name: m[4]!, oid: m[2]!, size: Number(m[3]) }] : [];
  });
}

/** The content of blobs, in order; undefined for one that is not in the repo. */
export async function readBlobs(repo: string, oids: string[]): Promise<(Buffer | undefined)[]> {
  if (oids.length === 0) return [];
  // latin1: the sizes git says are in bytes.
  const out = await gitOk(repo, ['cat-file', '--batch'], { input: oids.map((o) => `${o}\n`).join(''), env: ENV, encoding: 'latin1' });
  let at = 0;
  return oids.map(() => {
    const end = out.indexOf('\n', at);
    const m = /^[0-9a-f]{40,64} blob (\d+)$/.exec(out.slice(at, end));
    at = end + 1;
    if (!m) return undefined;
    const size = Number(m[1]);
    const text = out.slice(at, at + size);
    if (text.length !== size) throw new DiffError('git ended in the middle of a file');
    at += size + 1;
    return Buffer.from(text, 'latin1');
  });
}

/** Beats every other list of files to skip, also those of the folders above this one: nothing is hidden from a search. */
const SEARCH_ALL = { name: '.rgignore', text: '!*\n' };

/**
 * The bytes of a text as the search reads them. It gives a file up at its first zero byte, and takes one with a UTF-16 mark
 * for UTF-16, while git shows both as text. No line moves.
 */
function searchable(b: Buffer): Buffer {
  const marked = b.length > 1 && ((b[0] === 0xff && b[1] === 0xfe) || (b[0] === 0xfe && b[1] === 0xff));
  const out = Buffer.from(marked ? b.subarray(2) : b);
  for (let i = out.indexOf(0); i >= 0; i = out.indexOf(0, i + 1)) out[i] = 0x20;
  return out;
}

const isBinary = (b: Buffer): boolean => b.subarray(0, 8000).includes(0);

export function lineCount(b: Buffer): number {
  let n = 0;
  for (let i = b.indexOf(10); i >= 0; i = b.indexOf(10, i + 1)) n++;
  return b.length > 0 && b[b.length - 1] !== 10 ? n + 1 : n;
}

/** Remove the folder. A file that somebody still holds open, as on Windows, is tried again for a moment. */
export function removeFolder(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export type Folder = {
  /** How many lines each changed text file has in this commit. */
  lines: Map<string, number>;
  /** Text files of the commit are not here: too large, too many, or with a name that cannot be a file. Settings do not count. */
  partial: boolean;
};

/** Write a new file. False when its name, or a folder of it, is taken: a file system can take two names for one that we do not. */
export function putFile(dir: string, name: string, data: Buffer): boolean {
  const file = path.join(dir, ...name.split('/'));
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    // wx: never through something that is there already.
    writeFileSync(file, data, { flag: 'wx', mode: 0o600 });
    return true;
  } catch (e) {
    if (['EEXIST', 'ENOTDIR', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return false;
    throw e;
  }
}

/** Write the text files of `commit` into the new folder `dir`, the changed ones first. */
export async function writeFolder(repo: string, commit: string, dir: string, changed: readonly string[], signal: AbortSignal, limits: FolderLimits = FOLDER_LIMITS): Promise<Folder> {
  removeFolder(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(dir, SEARCH_ALL.name), SEARCH_ALL.text, { flag: 'wx', mode: 0o600 });
  const first = new Set(changed);
  const all = parseTree(await gitOk(repo, ['ls-tree', '-r', '-z', '-l', '--full-tree', commit], { env: ENV, maxOutput: LIST_MAX }));
  const blobs = [...all.filter((b) => first.has(b.name)), ...all.filter((b) => !first.has(b.name))];
  const out: Folder = { lines: new Map(), partial: false };
  /** The names taken, as a file system that ignores case sees them: files, and the folders above them. */
  const taken = new Map<string, 'file' | 'folder'>();
  const place = (name: string): boolean => {
    const key = name.normalize('NFC').toLowerCase();
    const above = key.split('/').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('/'));
    if (taken.has(key) || above.some((d) => taken.get(d) === 'file')) return false;
    taken.set(key, 'file');
    for (const d of above) taken.set(d, 'folder');
    return true;
  };
  let bytes = 0;
  let files = 0;
  let batch: Blob[] = [];
  let batched = 0;
  const flush = async () => {
    signal.throwIfAborted();
    const contents = await readBlobs(repo, batch.map((b) => b.oid));
    batch.forEach((b, i) => {
      const data = contents[i];
      if (data === undefined) out.partial = true;
      if (data === undefined || isBinary(data)) return;
      if (first.has(b.name)) out.lines.set(b.name, lineCount(data));
      if (!isPlainFile(b.name) || !place(b.name)) {
        out.partial ||= !isSettings(b.name);
        return;
      }
      if (!putFile(dir, b.name, searchable(data))) out.partial = true;
    });
    batch = [];
    batched = 0;
  };
  for (const b of blobs) {
    if (b.size > limits.fileBytes || (!first.has(b.name) && (!isPlainFile(b.name) || files >= limits.files || bytes + b.size > limits.bytes))) {
      out.partial ||= !isSettings(b.name);
      continue;
    }
    files++;
    bytes += b.size;
    batch.push(b);
    batched += b.size;
    if (batch.length >= BATCH.files || batched >= BATCH.bytes) await flush();
  }
  await flush();
  return out;
}

/** Characters kept of the repo's rules, all files together. */
const RULES_MAX = 60_000;
const RULE_FILES = ['AGENTS.md', 'CLAUDE.md', 'CONTRIBUTING.md'];

/**
 * The repo's own rules for people and agents, at the root and in the folders above the changed files. From the commit
 * the branch left, so that the author of the code does not write the rules it is held to.
 */
export async function repoRules(repo: string, commit: string, changed: readonly string[]): Promise<{ rules: { name: string; text: string }[]; cut: boolean }> {
  const folders = new Set(['']);
  for (const f of changed) f.split('/').slice(0, -1).forEach((_, i, parts) => folders.add(`${parts.slice(0, i + 1).join('/')}/`));
  const wanted = new Set([...folders].flatMap((d) => RULE_FILES.map((r) => `${d}${r}`)));
  const tree = parseTree(await gitOk(repo, ['ls-tree', '-r', '-z', '-l', '--full-tree', commit], { env: ENV, maxOutput: LIST_MAX }));
  const found = tree.filter((b) => wanted.has(b.name) && b.size <= FOLDER_LIMITS.fileBytes).sort((a, b) => a.name.split('/').length - b.name.split('/').length);
  const texts = await readBlobs(repo, found.map((b) => b.oid));
  let left = RULES_MAX;
  let cut = tree.some((b) => wanted.has(b.name) && b.size > FOLDER_LIMITS.fileBytes);
  const rules = found.flatMap((b, i) => {
    const all = texts[i]?.toString('utf8') ?? '';
    const text = all.slice(0, left);
    cut ||= text.length < all.length;
    left -= text.length;
    return text.trim() === '' ? [] : [{ name: b.name, text }];
  });
  return { rules, cut };
}
