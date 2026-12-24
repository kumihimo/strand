import { realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, win32 } from 'node:path';
import { assertSafeSegment } from '../core/sessions.ts';
import { BEAD_ID, NO_SUCH_ID } from '../core/bead-rules.ts';

/** Types POST /api/open may launch; everything else is refused. */
const OPEN_ALLOWED = new Set(['.html', '.htm', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.pdf', '.mp4', '.webm', '.mov', '.md', '.txt', '.json', '.csv', '.pptx', '.docx', '.xlsx', '.gz']);
const BLOCKED_EXT = new Set(['.exe', '.bat', '.cmd', '.com', '.ps1', '.sh', '.msi', '.lnk', '.app', '.js', '.vbs']);

const NO_FILE = 'This is not the name of an artefact.';
const OUTSIDE = 'This file is outside the artefacts folder.';

function refuse(reason: string): never {
  throw new Error(reason);
}

export function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i).toLowerCase();
}

const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);

/** Real path of a kept file under `<trackerDir>/artefacts/<beadId>/`, or throw an error that says why. */
export function resolveArtefact(trackerDir: string, beadId: string, rel: string, opts: { forOpen?: boolean } = {}): string {
  if (typeof beadId !== 'string' || !BEAD_ID.test(beadId)) refuse(NO_SUCH_ID);
  try {
    assertSafeSegment(beadId, 'bead id');
  } catch {
    refuse(NO_SUCH_ID);
  }
  if (typeof rel !== 'string' || !rel) refuse(NO_FILE);
  if (rel.includes('\0')) refuse(NO_FILE);
  if (isAbsolute(rel) || win32.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.startsWith('/') || rel.startsWith('\\')) {
    refuse(NO_FILE);
  }
  const parts = rel.split(/[\\/]+/).filter((s) => s !== '' && s !== '.');
  if (parts.length === 0) refuse(NO_FILE);
  if (parts.includes('..')) refuse(OUTSIDE);
  // Win32 strips trailing dots/spaces and treats ':' as an alternate data stream, so the extension could lie.
  if (parts.some((p) => p.includes(':') || p.endsWith('.') || p.endsWith(' '))) refuse(NO_FILE);
  if (BLOCKED_EXT.has(extOf(parts[parts.length - 1]))) refuse('Strand does not open programs and scripts.');

  const base = join(trackerDir, 'artefacts', beadId);
  let root: string;
  let real: string;
  try {
    // Per-bead root: a symlink from one bead's folder into another's must not pass.
    root = realpathSync.native(base);
    real = realpathSync.native(join(base, ...parts));
  } catch {
    return refuse('This file is gone. Refresh the list.');
  }
  const back = relative(fold(root), fold(real));
  if (!back || back.startsWith('..') || isAbsolute(back)) refuse(OUTSIDE);
  // The extension is judged again on the real name: a symlink must not launder a script.
  if (BLOCKED_EXT.has(extOf(basename(real)))) refuse('Strand does not open programs and scripts.');
  const st = statSync(real);
  if (!st.isFile()) refuse(NO_FILE);
  if (opts.forOpen) {
    if (!OPEN_ALLOWED.has(extOf(basename(real)))) refuse('Strand does not open this type of file. Open it from its folder.');
    if (process.platform !== 'win32' && (st.mode & 0o111) !== 0) refuse('Strand does not open this type of file. Open it from its folder.');
  }
  return real;
}

/** Only http(s) links may be opened. */
export function checkUrl(url: string): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return refuse('Only http and https links can be opened.');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') refuse('Only http and https links can be opened.');
  return u;
}

const TYPES: Record<string, string> = {
  '.html': 'text/html', '.htm': 'text/html',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.pdf': 'application/pdf', '.gz': 'application/gzip',
};

export function contentTypeFor(name: string): string {
  return TYPES[extOf(name)] ?? 'application/octet-stream';
}
