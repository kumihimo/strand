import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { homeDir } from './config.ts';
import { runTool } from './vendor.ts';
import { assertSafeSegment, entryFor, isManager, pendingArchives, transcriptChanged, writeEntry } from './sessions.ts';
import type { AnyEntry } from './sessions.ts';
import type { ArtefactsVcs } from './config.ts';

const gzipAsync = promisify(gzip);

export type ArchiveOptions = {
  vcs: ArtefactsVcs;
  /** Adds a bead comment; best effort (a failure is logged, never fatal). */
  comment?: (beadId: string, text: string) => Promise<void>;
};

async function git(cwd: string, args: string[]): Promise<void> {
  const r = await runTool('git', args, { cwd });
  if (r.code !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr.trim()}`);
}

/**
 * Where Claude Code keeps a session's transcript: `<config dir>/projects/<encoded cwd>/<session id>.jsonl`.
 * The config dir is `CLAUDE_CONFIG_DIR` (absolute only), else `<home>/.claude`. The encoding of the cwd is
 * Claude Code's own and is not copied here: each project folder is looked in, one level deep. Undefined when
 * no file is found.
 */
export function findTranscript(env: NodeJS.ProcessEnv, sessionId: string, platform: NodeJS.Platform = process.platform): string | undefined {
  try {
    assertSafeSegment(sessionId, 'session id');
    const set = env.CLAUDE_CONFIG_DIR;
    if (set && !isAbsolute(set)) return undefined;
    const projects = join(set || join(homeDir(env, platform), '.claude'), 'projects');
    for (const d of readdirSync(projects, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const file = join(projects, d.name, `${sessionId}.jsonl`);
      if (existsSync(file)) return file;
    }
  } catch {
    // No projects folder, or an unsafe id: nothing to find.
  }
  return undefined;
}

/**
 * Gzip one ended session's transcript into the tracker, commit it when the artefacts are under git, and
 * comment `session <id> archived` on the bead. A session resumed meanwhile, or whose transcript grew meanwhile, is
 * neither marked nor commented on: its next archive does both. A manager chat's goes under its scope, with no comment. Returns ''
 * when there is nothing to archive.
 */
export async function archiveTranscript(trackerDir: string, e: AnyEntry, opts: ArchiveOptions): Promise<string> {
  const owner = isManager(e) ? e.scope : e.beadId;
  assertSafeSegment(owner, 'bead id');
  assertSafeSegment(e.sessionId, 'session id');
  if (!e.transcriptPath) return '';
  // Async reads, gzip and writes: the cockpit runs this on its server's event loop.
  let raw: Buffer;
  try {
    raw = await readFile(e.transcriptPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
  const target = join(trackerDir, 'artefacts', owner, 'sessions', `${e.sessionId}.jsonl.gz`);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, await gzipAsync(raw));
  if (opts.vcs !== 'none') {
    const rel = relative(trackerDir, target).replace(/\\/g, '/');
    await git(trackerDir, ['add', '--', rel]);
    const staged = await runTool('git', ['diff', '--cached', '--quiet', '--', rel], { cwd: trackerDir });
    if (staged.code === 1) {
      await git(trackerDir, ['commit', '-m', `${owner}: archive session ${e.sessionId}`, '--', rel]);
    } else if (staged.code !== 0) {
      throw new Error(`git diff --cached failed: ${staged.stderr.trim()}`);
    }
  }
  // The entry may have changed while this ran (a resume, a release, a second record of the same end): keep that.
  const now = entryFor(trackerDir, e.sessionId) ?? e;
  if (!now.endedAt || transcriptChanged(now.transcriptPath ?? e.transcriptPath, raw.length)) return target;
  writeEntry(trackerDir, { ...now, archived: true, archivedSize: raw.length });
  if (opts.comment && !isManager(e)) {
    try {
      await opts.comment(owner, `session ${e.sessionId} archived`);
    } catch (err) {
      console.error(`strand: comment on ${owner} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return target;
}

/** Archive every ended, unarchived session; failures are skipped so one bad entry never blocks the rest. */
export async function archivePending(trackerDir: string, opts: ArchiveOptions): Promise<string[]> {
  const done: string[] = [];
  for (const e of pendingArchives(trackerDir)) {
    try {
      const p = await archiveTranscript(trackerDir, e, opts);
      if (p) done.push(p);
    } catch (err) {
      console.error(`strand: archive ${e.sessionId} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return done;
}
