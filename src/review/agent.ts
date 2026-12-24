// One agent of a review: a headless `claude -p` that reads a hostile folder (ADR 0058). It gets no tool but reading in
// that folder, none of the engineer's or the code's settings, hooks, skills, plugins or MCP servers, and an environment
// with nothing of Strand, Beads or the forges in it. A Claude Code without one of the guards is refused, never run.
import { run } from '../core/exec.ts';
import { plainText } from '../core/review.ts';
import { SYSTEM } from './prompts.ts';

/** Only these tools, and with `--restricted` only in the folder the agent runs in. */
export const TOOLS = 'Read,Grep,Glob';

/**
 * The guards. `--restricted`: file tools stay in the working folder, nothing that runs code, no settings files but managed
 * ones. `--safe-mode`: no CLAUDE.md, skills, plugins, hooks, MCP servers, commands or agents. The rest says it once more, or
 * keeps the session out of the engineer's list and nobody asked for a permission.
 */
const GUARDS = [
  '--restricted',
  '--safe-mode',
  '--tools', TOOLS,
  '--strict-mcp-config',
  '--disallowedTools', 'mcp__*',
  '--disable-slash-commands',
  '--no-chrome',
  '--no-session-persistence',
  '--permission-mode', 'dontAsk',
  '--permission-prompts', 'none',
];

/** The options `claude --help` must list before an agent runs: every guard, and what bounds and reads its answer. */
export const NEEDED = [...GUARDS.filter((a) => a.startsWith('--')), '--output-format', '--json-schema', '--max-budget-usd', '--session-id', '--system-prompt'];

export type AgentTask = { prompt: string; schema: string; usd: number; session: string };

export function agentArgs(t: Omit<AgentTask, 'prompt'>, model: readonly string[]): string[] {
  return ['-p', ...GUARDS, '--output-format', 'json', '--json-schema', t.schema, '--max-budget-usd', String(t.usd), '--session-id', t.session, ...model, '--system-prompt', SYSTEM];
}

/** What a program needs to run and Claude Code to sign in and reach its API, in capitals. */
const KEEP = new Set([
  'PATH', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USER', 'USERNAME', 'LOGNAME', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA', 'ALLUSERSPROFILE',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LANGUAGE', 'TZ',
  'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_GIT_BASH_PATH',
]);
const KEEP_STARTS = ['LC_', 'ANTHROPIC_', 'CLAUDE_CODE_USE_'];
/** The keys of a cloud, only for somebody whose Claude Code runs on it. */
const CLOUDS: [string, string[]][] = [
  ['CLAUDE_CODE_USE_BEDROCK', ['AWS_']],
  ['CLAUDE_CODE_USE_VERTEX', ['GOOGLE_', 'CLOUD_ML_', 'VERTEX_', 'GCLOUD_']],
  ['CLAUDE_CODE_USE_FOUNDRY', ['AZURE_']],
];

/** The whole environment of an agent. Names keep their case: on Windows the path is `Path`. */
export function agentEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const starts = [...KEEP_STARTS, ...CLOUDS.flatMap(([on, names]) => (env[on] ? names : []))];
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    const up = k.toUpperCase();
    if (v !== undefined && (KEEP.has(up) || starts.some((s) => up.startsWith(s)))) out[k] = v;
  }
  return { ...out, DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_ARTIFACT: '1' };
}

const HELP_MS = 30_000;

/** Throw unless this Claude Code has every option an agent needs. */
export async function checkClaude(claude: string, env: Record<string, string>): Promise<void> {
  const r = await run(claude, ['--help'], { exactEnv: env, timeoutMs: HELP_MS, maxOutput: 1_000_000 });
  const has = new Set(r.stdout.match(/--[a-zA-Z][a-zA-Z-]*/g) ?? []);
  const lacks = NEEDED.filter((f) => !has.has(f));
  if (r.code !== 0 || lacks.length > 0) {
    throw new Error(`This Claude Code cannot run a review safely${lacks.length > 0 ? `: it has no ${lacks.slice(0, 3).join(', ')}` : ''}. Update it with "claude update", then start again.`);
  }
}

/** An agent that ended without an answer, and what it cost all the same. */
export class AgentError extends Error {
  usd: number;
  constructor(message: string, usd: number) {
    super(message);
    this.usd = usd;
  }
}

const OUTPUT_MAX = 2_000_000;

/** Run one agent to its end. Its structured answer is still to be checked. Throws for anything but a finished run. */
export async function runAgent(
  t: AgentTask,
  o: { claude: string; model: readonly string[]; env: Record<string, string>; folder: string; ms: number; onSpawn: (pid: number) => void },
): Promise<{ answer: unknown; usd: number }> {
  const r = await run(o.claude, agentArgs(t, o.model), { cwd: o.folder, exactEnv: o.env, input: t.prompt, timeoutMs: o.ms, maxOutput: OUTPUT_MAX, onSpawn: o.onSpawn });
  let v: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(r.stdout);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) v = parsed as Record<string, unknown>;
  } catch {
    // Not an answer.
  }
  const cost = v?.total_cost_usd;
  const usd = typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : 0;
  if (r.code !== 0 || v === undefined || v.type !== 'result' || v.is_error !== false || v.structured_output === undefined) {
    const said = v?.subtype === 'error_max_budget_usd' ? `it reached its limit of $${t.usd}` : plainText(typeof v?.result === 'string' && v.is_error === true ? v.result : r.stderr, 200);
    throw new AgentError(said || (r.code !== 0 ? `it ended with exit code ${r.code}` : 'it gave no answer'), usd);
  }
  return { answer: v.structured_output, usd };
}
