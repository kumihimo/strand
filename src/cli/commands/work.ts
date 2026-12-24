import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { BD_ENV, PLUGIN_ROOT, bundledSessionPath, runTool } from '../../core/vendor.ts';
import { SCOPE_ENV, SESSION_ENV } from '../../core/chats.ts';
import { clearBinding, writeBinding } from '../../core/binding.ts';
import { defaultSpecFormat, type SpecFormat } from '../../core/spec.ts';
import type { BranchMode } from '../../core/config.ts';
import { branchesOf, contextOf } from '../../core/facts.ts';
import { sameRepoName } from '../../core/folders.ts';
import { CLAUDE_DEFAULT, DEFAULT_CLAUDE_EFFORT, DEFAULT_CLAUDE_MODEL, SESSION_ID, beadBranch, isSafeRepoName, repoOf } from '../../core/naming.ts';
import { parseRemote } from '../../core/gitea.ts';
import { beganIn, entryFor, recordEnd, recordResume, recordStart, sessionsFor } from '../../core/sessions.ts';
import { loadSnapshot, localStage, wipOf } from '../../core/snapshot.ts';
import { checkBuild } from '../../core/wip.ts';
import { beadMode, beginBead, isWorktreePlace, worktreeDir, worktreeOf } from '../../core/worktree.ts';
import { markMade } from '../../core/presence.ts';
import { ensureWorktree } from '../../core/worktree-git.ts';
import type { Ctx } from '../ctx.ts';
import { launchInteractive } from '../launch.ts';
import { closedBead, noBead } from '../../core/bead-rules.ts';

export { isWorkItem } from '../../core/snapshot.ts';

const FORMATS: SpecFormat[] = ['checklist', 'gwt', 'ears', 'repro', 'document', 'brief'];

type HasRepo = { id: string; labels: string[] };

/** `<workspace>/<repo>` for the bead's repo label, or undefined when there is no label or it could escape the workspace. */
export function repoPath(workspaceRoot: string, bead: HasRepo): string | undefined {
  const repo = repoOf(bead);
  if (!repo || !isSafeRepoName(repo)) return undefined;
  return join(workspaceRoot, repo);
}

/** The bead's repo folder; throws the user-facing errors when the label or folder is missing. */
export function repoDirFor(workspaceRoot: string, bead: HasRepo): string {
  const repo = repoOf(bead);
  if (!repo) throw new Error(`Bead ${bead.id} has no repo. Choose one in its Edit form first.`);
  const dir = repoPath(workspaceRoot, bead);
  if (!dir) throw new Error(`Bead ${bead.id} has a repo Strand cannot use: ${repo}. Choose another in its Edit form.`);
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`The repo folder ${dir} was not found. Clone it there, or choose another repo.`);
  return dir;
}

/**
 * The folder the bead's session runs in (ADR 0043): its repo folder, or in worktree mode its own worktree, made here
 * when it is not there. `at` is the worktree a resumed session began in, which its transcript is kept under.
 */
export async function beadFolder(ctx: Pick<Ctx, 'config' | 'err'>, bead: HasRepo, mode: BranchMode, at?: string): Promise<string> {
  const { workspaceRoot } = ctx.config;
  const repoDir = repoDirFor(workspaceRoot, bead);
  if (mode === 'gitbutler') return repoDir;
  const dir = at ?? worktreeOf(ctx.config, bead.id) ?? worktreeDir(workspaceRoot, bead.id);
  if (!existsSync(dir)) ctx.err(`Making the worktree ${dir} ...`); // a large repo takes a while
  await ensureWorktree(repoDir, dir, branchesOf(bead.labels), ctx.err);
  if (basename(dir) === bead.id) markMade(ctx.config.trackerDir, dir);
  return dir;
}

/**
 * The bead's context folders that exist, as `<workspace>/<folder>`. A missing one is skipped, with one warning
 * line for all of them. An unsafe name or the primary repo itself is left out.
 */
function contextDirs(ctx: Pick<Ctx, 'config' | 'err'>, bead: HasRepo): string[] {
  const out: string[] = [];
  const missing: string[] = [];
  const seen: string[] = [];
  for (const name of contextOf(bead.labels)) {
    const primary = repoOf(bead);
    if (!isSafeRepoName(name) || (primary !== undefined && sameRepoName(name, primary))) continue;
    if (seen.some((s) => sameRepoName(s, name))) continue;
    seen.push(name);
    const dir = join(ctx.config.workspaceRoot, name);
    if (existsSync(dir) && statSync(dir).isDirectory()) out.push(dir);
    else missing.push(name);
  }
  if (missing.length) ctx.err(`warning: Context folders not found, left out: ${missing.join(', ')}`);
  return out;
}

/**
 * The plugin folder every session gets with `--plugin-dir`, so nothing is installed at user scope: the folder
 * holding the running CLI (the checkout, or the app's resources/app), or `STRAND_PLUGIN_DIR` (read only from the
 * environment) in its place. A folder without `.claude-plugin` gets one warning line and no flag.
 */
function pluginDir(ctx: Pick<Ctx, 'env' | 'err' | 'pluginRoot'>): string | undefined {
  const raw = ctx.env.STRAND_PLUGIN_DIR;
  if (!raw) {
    const own = ctx.pluginRoot ?? PLUGIN_ROOT;
    if (existsSync(join(own, '.claude-plugin'))) return own;
    ctx.err(`warning: ${own} has no .claude-plugin folder. The plugin is not loaded.`);
    return undefined;
  }
  // A relative path would resolve against the bead's repo folder (a cockpit terminal's cwd): never load from there.
  if (!isAbsolute(raw)) {
    ctx.err(`warning: STRAND_PLUGIN_DIR ${raw} is not a full path. The plugin is not loaded.`);
    return undefined;
  }
  const dir = resolve(raw);
  if (existsSync(join(dir, '.claude-plugin'))) return dir;
  ctx.err(`warning: STRAND_PLUGIN_DIR ${raw} has no .claude-plugin folder. The plugin is not loaded.`);
  return undefined;
}

/**
 * The `--mcp-config` value for a session the session host started (STRAND_HOST_PIPE set): one stdio server,
 * `strand-messages`, the message bridge of RFC 0005 section 8, run by the Node running this command (the bundled
 * one under the host) from the plugin folder passed to `--plugin-dir`. Its credentials stay in the session's env,
 * never on a command line. Undefined outside the host, or with one warning when the plugin has no bridge.
 */
function messageBridge(ctx: Pick<Ctx, 'env' | 'err'>, plugin: string): string | undefined {
  if (!ctx.env.STRAND_HOST_PIPE) return undefined;
  const bridge = join(plugin, 'src', 'host', 'mcp-bridge.ts');
  if (!existsSync(bridge)) {
    ctx.err(`warning: ${bridge} was not found. Messages between sessions are off.`);
    return undefined;
  }
  return JSON.stringify({ mcpServers: { 'strand-messages': { type: 'stdio', command: process.execPath, args: [bridge] } } });
}

/** The plugin and, under the host, the message bridge. `--mcp-config` takes several values: another option must follow. */
export function pluginArgs(ctx: Pick<Ctx, 'env' | 'err' | 'pluginRoot'>): string[] {
  const plugin = pluginDir(ctx);
  if (!plugin) return [];
  const bridge = messageBridge(ctx, plugin);
  return ['--plugin-dir', plugin, ...(bridge ? ['--mcp-config', bridge] : [])];
}

/** The model and the effort of the config, for a session and for an agent of a review. `default` means no flag. */
export function modelArgs(config: Pick<Ctx['config'], 'claudeModel' | 'claudeEffort'>): string[] {
  const model = config.claudeModel ?? DEFAULT_CLAUDE_MODEL;
  const effort = config.claudeEffort ?? DEFAULT_CLAUDE_EFFORT;
  return [...(model === CLAUDE_DEFAULT ? [] : ['--model', model]), ...(effort === CLAUDE_DEFAULT ? [] : ['--effort', effort])];
}

/**
 * Model, effort and permission mode come from the config and the environment only, never from a request or a bead
 * (ADR 0017). `default` means no flag.
 */
export function claudeConfigArgs(config: Ctx['config']): string[] {
  const out = modelArgs(config);
  const permissionMode = config.claudePermissionMode ?? CLAUDE_DEFAULT;
  if (permissionMode !== CLAUDE_DEFAULT) out.push('--permission-mode', permissionMode);
  return out;
}

/** The host that runs this terminal names itself in the environment; anything but 32 lower-case hex is ignored. */
export function hostIdOf(env: NodeJS.ProcessEnv): string | undefined {
  const id = env.STRAND_HOST_ID;
  return id !== undefined && /^[0-9a-f]{32}$/.test(id) ? id : undefined;
}

/**
 * The plugin's commands run `node` and the skill runs `bd`: the copies the app carries come first, and bd sends
 * no usage metrics. `git`: the session works in a worktree with plain git, so the bundled one joins when PATH has none.
 */
export function sessionToolEnv(ctx: Pick<Ctx, 'env' | 'pluginRoot'>, git = false): Record<string, string> {
  return { ...BD_ENV, ...bundledSessionPath(ctx.env, { root: ctx.pluginRoot ?? PLUGIN_ROOT }, git) };
}

/** owner/repo of the folder's `origin` remote, or undefined when there is none or it cannot be parsed. */
export async function originOf(repoDir: string): Promise<{ owner: string; repo: string; host: string } | undefined> {
  try {
    const r = await runTool('git', ['remote', 'get-url', 'origin'], { cwd: repoDir });
    if (r.code !== 0) return undefined;
    const { baseUrl, owner, repo } = parseRemote(r.stdout.trim());
    return { owner, repo, host: new URL(baseUrl).hostname.toLowerCase() };
  } catch {
    return undefined;
  }
}

/** `strand work <id>`: claim the bead, start a Claude session for it in its repo folder or its worktree, bound to it. */
export async function main(args: string[], ctx: Ctx): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      format: { type: 'string' },
      json: { type: 'boolean' },
      specify: { type: 'boolean' },
      resume: { type: 'string' },
      'session-id': { type: 'string' },
    },
  });
  const id = positionals[0];
  if (!id || positionals.length > 1) {
    throw new Error('usage: strand work <bead-id> [--specify] [--resume <session-id> | --session-id <session-id>] [--format <spec-format>]');
  }
  if (values.specify && values.resume !== undefined) throw new Error('Use --specify or --resume, not both.');
  // The id for a new session, given by the cockpit so it can end exactly this session later.
  const given = values['session-id'];
  if (given !== undefined && values.resume !== undefined) throw new Error('Use --session-id or --resume, not both.');
  if (given !== undefined && !SESSION_ID.test(given)) throw new Error(`${given} is not a session id.`);
  if (values.format !== undefined && !FORMATS.includes(values.format as SpecFormat)) {
    throw new Error(`${values.format} is not a spec format. Use one of ${FORMATS.join(', ')}.`);
  }

  const snap = await loadSnapshot(ctx.beads);
  const bead = snap.beads.get(id);
  if (!bead) throw new Error(noBead(id));
  if (bead.status === 'closed') throw new Error(closedBead(id));
  repoDirFor(ctx.config.workspaceRoot, bead);
  const stage = localStage(bead);
  if (stage === 'build') {
    const verdict = checkBuild(wipOf(snap, id), ctx.config.wip, ctx.config.wip.mode);
    if (!verdict.ok) throw new Error(verdict.reason);
    if (verdict.reason) ctx.out(`warning: ${verdict.reason}`);
  }

  const tracker = ctx.config.trackerDir;
  const resume = values.resume;
  if (resume !== undefined) {
    const known = SESSION_ID.test(resume) && sessionsFor(tracker, id).some((s) => s.sessionId === resume);
    if (!known) throw new Error(`Session ${resume} is not one of bead ${id}.`);
  }
  if (given !== undefined && entryFor(tracker, given) !== undefined) throw new Error(`Session ${given} exists already. Use --resume.`);

  // Before the claim: a worktree that cannot be made leaves the bead and the index as they were. Specify gets one too:
  // Claude Code keeps a session's transcript under the folder it began in, so the folder may not change at Build.
  const began = resume === undefined ? undefined : beganIn(tracker, resume);
  const at = began !== undefined && isWorktreePlace(ctx.config.workspaceRoot, began) ? began : undefined;
  // A session that began in the repo folder resumes there, also when its bead has moved to a worktree since.
  const mode = resume === undefined ? beadMode(ctx.config, bead) : at ? 'worktree' : 'gitbutler';
  const folder = await beadFolder(ctx, bead, mode, at);

  // On a resume `mode` is only about the folder that session began in: a bead put back to Backlog follows the setting.
  beginBead(ctx.config, bead, resume === undefined && bead.status === 'open' ? mode : undefined);
  if (bead.status === 'open') await ctx.beads.claim(id);
  const sessionId = resume ?? given ?? randomUUID();
  const host = hostIdOf(ctx.env);
  if (resume === undefined) recordStart(tracker, { sessionId, beadId: id, branch: beadBranch(bead), host, cwd: mode === 'worktree' ? folder : undefined });
  else recordResume(tracker, sessionId, host);
  // lastStage is the stage after the claim, so the first prompt after an approval says the stage changed.
  const claimed = bead.status === 'open' ? { ...bead, status: 'in_progress' } : bead;
  writeBinding(tracker, sessionId, { bead: id, lastStage: localStage(claimed) });
  await ctx.beads.comment(id, `session ${sessionId} ${resume === undefined ? 'started' : 'resumed'}`);

  const format = (values.format as SpecFormat | undefined) ?? defaultSpecFormat(bead.issue_type);
  const claude = ctx.config.claudePath ?? 'claude';
  const name = `${id} ${bead.title}`;
  const claudeArgs = [resume === undefined ? '--session-id' : '--resume', sessionId, ...claudeConfigArgs(ctx.config)];
  // `--add-dir` takes several values, so it never sits just before the prompt: `--name` (one value) is always
  // the last option.
  for (const dir of contextDirs(ctx, bead)) claudeArgs.push('--add-dir', dir);
  claudeArgs.push(...pluginArgs(ctx));
  claudeArgs.push('--name', name);
  // Specify starts with the skill and no plan mode: the session saves the spec to the bead and stops for approval.
  if (values.specify) claudeArgs.push(`/strand:work ${id}`);
  // A shell inside a manager chat may run this: the bead's session is not that chat.
  const chat = ctx.env[SCOPE_ENV] ? { [SCOPE_ENV]: '', [SESSION_ENV]: '' } : {};
  const env = { STRAND_BEAD_ID: id, STRAND_SPEC_FORMAT: format, ...chat, ...sessionToolEnv(ctx, beadMode(ctx.config, claimed) === 'worktree') };

  if (ctx.env.STRAND_DRY_RUN_CLAUDE === '1') {
    if (values.json) {
      ctx.out(JSON.stringify({ command: claude, args: claudeArgs, cwd: folder, sessionId, stage, env }));
    } else {
      ctx.out(`${claude} ${claudeArgs.map((a) => (a === name ? `"${a}"` : a)).join(' ')}`);
      ctx.out(`cwd: ${folder}`);
    }
    return 0;
  }
  try {
    return await launchInteractive(claude, claudeArgs, folder, { ...ctx.env, ...env });
  } catch (e) {
    // The session is not running: close its index entry so brief does not show it live forever.
    // A new session also loses its binding; a resumed one keeps it, it ran before.
    recordEnd(tracker, { sessionId });
    if (resume === undefined) clearBinding(tracker, sessionId);
    await ctx.beads.comment(id, `session ${sessionId} failed to ${resume === undefined ? 'start' : 'resume'}`).catch(() => {});
    throw e;
  }
}
