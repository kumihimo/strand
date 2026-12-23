import { parseArgs } from 'node:util';
import { dirname, resolve } from 'node:path';
import { auditReport, goneHostLines, onGitButler, worktreeReport } from '../../core/audit.ts';
import { configPath, homeDir } from '../../core/config.ts';
import { repoFolderOf } from '../../core/folders.ts';
import { liveSessions, managerSessions } from '../../core/sessions.ts';
import { hostDir, hostFile, journalFile } from '../../host/paths.ts';
import { readHostFile } from '../../host/hostfile.ts';
import { pidAlive, readJournal } from '../../host/journal.ts';
import { loadSnapshot } from '../../core/snapshot.ts';
import { hasBut } from '../../core/worktree.ts';
import type { Ctx } from '../ctx.ts';

/** `strand audit [<repo>]`: every applied GitButler stack and every worktree with its beads and chats, and any drift. */
export async function main(args: string[], ctx: Ctx): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
  if (positionals.length > 1) throw new Error('usage: strand audit [<repo>]');
  const repoDir = resolve(ctx.cwd, positionals[0] ?? '.');
  const { trackerDir, branches } = ctx.config;
  const snap = await loadSnapshot(ctx.beads);
  // In worktree mode `but` is asked only when it is there, and only about a repo that GitButler still runs.
  const report = branches === 'worktree' && !(hasBut(ctx.config) && onGitButler(repoDir)) ? '' : await auditReport(repoFolderOf(repoDir), snap, { trackerDir });
  const worktrees = await worktreeReport(ctx.config, repoDir, snap);
  const lines = goneHostLines([...liveSessions(trackerDir), ...managerSessions(trackerDir)], knownHostIds(dirname(configPath(process.platform, ctx.env, homeDir(ctx.env)))));
  const text = [report, worktrees, ...lines].filter((x) => x !== '').join('\n');
  if (text) ctx.out(text);
  return 0;
}

/**
 * The ids of the hosts that still answer for sessions: the running host and the journal's hosts, of both the
 * installed app's host folder and a dev cockpit's (`hostDir`), so neither cockpit reports the other's sessions as gone.
 */
export function knownHostIds(configDir: string): Set<string> {
  const ids = new Set<string>();
  for (const dir of [hostDir(configDir, {}), hostDir(configDir, { STRAND_DEV: '1' })]) {
    const info = readHostFile(hostFile(dir));
    if (info && pidAlive(info.pid)) ids.add(info.id);
    for (const e of readJournal(journalFile(dir))) ids.add(e.hostId);
  }
  return ids;
}
