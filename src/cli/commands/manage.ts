import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { SCOPE_ENV, SESSION_ENV, WORKSPACE_SCOPE, chatName, chatOf, isScope } from '../../core/chats.ts';
import { SESSION_ID } from '../../core/naming.ts';
import { entryFor, managerFor, recordEnd, recordManagerStart, recordResume } from '../../core/sessions.ts';
import { loadSnapshot } from '../../core/snapshot.ts';
import type { Ctx } from '../ctx.ts';
import { launchInteractive } from '../launch.ts';
import { claudeConfigArgs, hostIdOf, pluginArgs, sessionToolEnv } from './work.ts';

const USAGE = 'usage: strand manage [--epic <id> | --milestone <id>] [--resume <session-id> | --session-id <session-id>]';

/**
 * `strand manage`: start or resume a manager chat, a Claude session in the workspace root that looks after a scope
 * (the workspace, an epic or a milestone). It claims no bead and writes nothing to the tracker's beads.
 */
export async function main(args: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      epic: { type: 'string' },
      milestone: { type: 'string' },
      resume: { type: 'string' },
      // The id for a new session, given by the cockpit so it can end exactly this session later.
      'session-id': { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  if (positionals.length > 0) throw new Error(USAGE);
  if (values.epic !== undefined && values.milestone !== undefined) throw new Error('Use --epic or --milestone, not both.');
  const given = values['session-id'];
  const resume = values.resume;
  if (given !== undefined && resume !== undefined) throw new Error('Use --session-id or --resume, not both.');
  if (given !== undefined && !SESSION_ID.test(given)) throw new Error(`${given} is not a session id.`);

  const kind = values.epic !== undefined ? 'epic' : values.milestone !== undefined ? 'milestone' : 'workspace';
  const id = values.epic ?? values.milestone;
  let scope = WORKSPACE_SCOPE;
  let title: string | undefined;
  if (id !== undefined) {
    if (!isScope(id)) throw new Error(`${id} is not a bead id.`);
    const snap = await loadSnapshot(ctx.beads);
    const bead = snap.beads.get(id);
    if (bead && bead.issue_type !== kind) throw new Error(`${id} is not ${kind === 'epic' ? 'an epic. Choose an epic.' : 'a milestone. Choose a milestone.'}`);
    ({ scope, title } = chatOf(snap, id));
  }

  const tracker = ctx.config.trackerDir;
  if (resume !== undefined) {
    const known = SESSION_ID.test(resume) ? managerFor(tracker, resume) : undefined;
    if (known?.scope !== scope) throw new Error(`Session ${resume} is not one of this chat.`);
    if (known.released) throw new Error(`Session ${resume} was released. Start a new chat.`);
  }
  if (given !== undefined && entryFor(tracker, given) !== undefined) throw new Error(`Session ${given} exists already. Use --resume.`);

  const sessionId = resume ?? given ?? randomUUID();
  const host = hostIdOf(ctx.env);
  if (resume === undefined) recordManagerStart(tracker, { sessionId, scope, host });
  else recordResume(tracker, sessionId, host);

  const claude = ctx.config.claudePath ?? 'claude';
  const name = chatName(scope, title);
  // `--name` (one value) is the last option, after those that take several.
  const claudeArgs = [resume === undefined ? '--session-id' : '--resume', sessionId, ...claudeConfigArgs(ctx.config), ...pluginArgs(ctx), '--name', name];
  // The hooks read the scope from the index; these cover a session it does not know yet (after a /clear). The
  // bead's variables are emptied, not left out: this may run in a shell that a bead's session started.
  const env = { [SCOPE_ENV]: scope, [SESSION_ENV]: sessionId, STRAND_BEAD_ID: '', STRAND_SPEC_FORMAT: '', ...sessionToolEnv(ctx) };
  const cwd = ctx.config.workspaceRoot;

  if (ctx.env.STRAND_DRY_RUN_CLAUDE === '1') {
    if (values.json) {
      ctx.out(JSON.stringify({ command: claude, args: claudeArgs, cwd, sessionId, scope, env }));
    } else {
      ctx.out(`${claude} ${claudeArgs.map((a) => (a === name ? `"${a}"` : a)).join(' ')}`);
      ctx.out(`cwd: ${cwd}`);
    }
    return 0;
  }
  try {
    return await launchInteractive(claude, claudeArgs, cwd, { ...ctx.env, ...env });
  } catch (e) {
    // The session is not running: close its index entry so the chat does not show it live forever.
    recordEnd(tracker, { sessionId });
    throw e;
  }
}
