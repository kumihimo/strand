import { parseArgs } from 'node:util';
import { dirname, resolve } from 'node:path';
import { auditReport, goneHostLines } from '../../core/audit.ts';
import { configPath, homeDir } from '../../core/config.ts';
import { liveSessions } from '../../core/sessions.ts';
import { hostFile, journalFile } from '../../host/paths.ts';
import { readHostFile } from '../../host/hostfile.ts';
import { pidAlive, readJournal } from '../../host/journal.ts';
import { loadSnapshot } from '../../core/snapshot.ts';
import type { Ctx } from '../ctx.ts';

/** `strand audit [<repo>]`: every applied GitButler stack with its beads and chats, and any drift. */
export async function main(args: string[], ctx: Ctx): Promise<number> {
  const { positionals } = parseArgs({ args, allowPositionals: true, options: {} });
  if (positionals.length > 1) throw new Error('usage: strand audit [<repo>]');
  const repoDir = resolve(ctx.cwd, positionals[0] ?? '.');
  const report = await auditReport(repoDir, await loadSnapshot(ctx.beads), { trackerDir: ctx.config.trackerDir });
  const lines = goneHostLines(liveSessions(ctx.config.trackerDir), runningHostId(ctx), readJournal(journalFile(configDir(ctx))).map((e) => e.hostId));
  const text = [report, ...lines].filter((x) => x !== '').join('\n');
  if (text) ctx.out(text);
  return 0;
}

function configDir(ctx: Ctx): string {
  return dirname(configPath(process.platform, ctx.env, homeDir(ctx.env)));
}

/** The id in `host.json`, when the host it names is alive. */
function runningHostId(ctx: Ctx): string | undefined {
  const info = readHostFile(hostFile(configDir(ctx)));
  return info && pidAlive(info.pid) ? info.id : undefined;
}
