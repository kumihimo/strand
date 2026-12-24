import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { neverUsed } from './first-run.ts';
import {
  CLAUDE_DEFAULT, CLAUDE_EFFORTS, CLAUDE_PERMISSION_MODES, DEFAULT_CLAUDE_EFFORT, DEFAULT_CLAUDE_MODEL, isClaudeEffort, isClaudeModel,
  isClaudePermissionMode,
} from './naming.ts';
import { sentence } from './names.ts';

/** Version control of the tracker's artefacts folder (ADR 0009). */
export type ArtefactsVcs = 'none' | 'git' | 'git-lfs';
export const ARTEFACTS_VCS: readonly ArtefactsVcs[] = ['none', 'git', 'git-lfs'];

/** What a WIP limit hit does: show the reason, or deny. */
export type WipMode = 'warn' | 'refuse';
export const WIP_MODES: readonly WipMode[] = ['warn', 'refuse'];

/** How a bead's branch is made: in a git worktree of the bead's own (ADR 0043), or on GitButler's shared workspace. */
export type BranchMode = 'worktree' | 'gitbutler';
export const BRANCH_MODES: readonly BranchMode[] = ['worktree', 'gitbutler'];
/** For someone new. Who used Strand before there was this default and never chose stays on GitButler (ADR 0056). */
export const DEFAULT_BRANCHES: BranchMode = 'worktree';
export const isBranchMode = (v: unknown): v is BranchMode => typeof v === 'string' && (BRANCH_MODES as readonly string[]).includes(v);

/** Whether a bead's session is told when CI fails on its pull request, or somebody comments there (ADR 0057). */
export type NewsMode = 'on' | 'off';
export const NEWS_MODES: readonly NewsMode[] = ['on', 'off'];

/** The switches of the desktop notifications and the tray (ADR 0059), with the env variable of each. All are on by default. */
export const SWITCHES = {
  notifyApproval: 'NOTIFY_APPROVAL',
  notifyFailed: 'NOTIFY_FAILED',
  notifyReview: 'NOTIFY_REVIEW',
  tray: 'TRAY',
} as const;
export type SwitchKey = keyof typeof SWITCHES;
export const SWITCH_KEYS = Object.keys(SWITCHES) as SwitchKey[];

/**
 * The cockpit's settings. `cockpit.window` went with strand cockpit (ADR 0036) and `cockpit.browserPath` with the
 * Chromium window (ADR 0022): a file that still has either loads, and they are ignored.
 */
export type CockpitConfig = { maxSessions: number };

export type Config = {
  workspaceRoot: string;
  trackerDir: string;
  docsRepo: string;
  giteaUrl?: string;
  wip: { build: number; review: number; mode: WipMode };
  artefactsVcs: ArtefactsVcs;
  branchPrefix?: string;
  /** How branches are made. loadConfig always sets it (`branchModeOf`). */
  branches?: BranchMode;
  /** loadConfig always sets it. */
  prNews?: NewsMode;
  /** Whether a desktop notification is shown for each kind of event (ADR 0059). loadConfig always sets them. */
  notifyApproval?: NewsMode;
  notifyFailed?: NewsMode;
  notifyReview?: NewsMode;
  /** Whether closing the window leaves the app in the tray. loadConfig always sets it. */
  tray?: NewsMode;
  claudePath?: string;
  /** The GitButler `but` program, when it is not on PATH (first-run setup saves it, ADR 0029). */
  butPath?: string;
  /** The GitHub CLI `gh` program, when it is not on PATH (first-run setup saves it, ADR 0029). */
  ghPath?: string;
  /** Model for `strand work` sessions: an alias or id, or `default` for no flag. loadConfig always sets it. */
  claudeModel?: string;
  /** Effort for `strand work` sessions: low, medium, high, xhigh, max, or `default` for no flag. loadConfig always sets it. */
  claudeEffort?: string;
  /** Permission mode for `strand work` sessions, or `default` for no flag. loadConfig always sets it. */
  claudePermissionMode?: string;
  cockpit: CockpitConfig;
};

/**
 * Validate a claudePermissionMode value (from the config file or the env). Unlike model and effort, a bad value
 * fails the load: guessing a mode could grant more than the engineer meant.
 */
export function parseClaudePermissionMode(v: unknown, where: string): string {
  if (isClaudePermissionMode(v)) return v;
  throw new Error(`${where}: claudePermissionMode is ${String(v)}. Use one of ${CLAUDE_PERMISSION_MODES.join(', ')}.`);
}

/** Validate a cockpit.maxSessions value: a positive whole number (a numeric string is accepted for the env). */
export function parseMaxSessions(v: unknown, where: string): number {
  const n = typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v;
  if (typeof n === 'number' && Number.isInteger(n) && n > 0) return n;
  throw new Error(`${where}: cockpit.maxSessions is ${String(v)}. Use a whole number from 1.`);
}

/** Validate an artefactsVcs value (from the config file, the env or the installer flag). */
export function parseArtefactsVcs(v: unknown, where: string): ArtefactsVcs {
  if (typeof v === 'string' && (ARTEFACTS_VCS as readonly string[]).includes(v)) return v as ArtefactsVcs;
  throw new Error(`${where}: artefactsVcs is ${String(v)}. Use one of ${ARTEFACTS_VCS.join(', ')}.`);
}

/** Validate a wip.mode value (from the config file or the env). */
export function parseWipMode(v: unknown, where: string): WipMode {
  if (typeof v === 'string' && (WIP_MODES as readonly string[]).includes(v)) return v as WipMode;
  throw new Error(`${where}: wip.mode is ${String(v)}. Use one of ${WIP_MODES.join(', ')}.`);
}

/** What is written to disk: trackerDir/docsRepo only when they are not the defaults derived from workspaceRoot. */
export type StoredConfig = Omit<Config, 'trackerDir' | 'docsRepo' | 'cockpit'> &
  Partial<Pick<Config, 'trackerDir' | 'docsRepo' | 'cockpit'>>;

export type ConfigOptions = {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
};

function pathFor(platform: NodeJS.Platform): typeof path.posix {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** Env var prefixes: the current one, and the one read as a fallback for one release (ADR 0021). */
export const ENV_PREFIX = 'STRAND_';
export const LEGACY_ENV_PREFIX = 'SDLC_';

let legacyWarned = false;

/** Let the next applyLegacyEnv warn again. For tests only. */
export function resetLegacyEnvWarning(): void {
  legacyWarned = false;
}

/**
 * Fill each unset `STRAND_<X>` from a non-empty `SDLC_<X>` in `env` (changed in place and returned), so the
 * rest of the code reads only `STRAND_*`. The old variables are left as they are. The first time a process
 * uses any old variable, one deprecation line goes to stderr naming those it read.
 */
export function applyLegacyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const used: string[] = [];
  for (const k of Object.keys(env)) {
    if (!k.startsWith(LEGACY_ENV_PREFIX) || !env[k]) continue;
    const next = ENV_PREFIX + k.slice(LEGACY_ENV_PREFIX.length);
    if (env[next]) continue;
    env[next] = env[k];
    used.push(k);
  }
  if (used.length > 0 && !legacyWarned) {
    legacyWarned = true;
    console.error(
      `warning: Rename the variables SDLC_* to STRAND_* (read: ${used.sort().join(', ')}). ` +
        'They stop working in the next release.',
    );
  }
  return env;
}

/** A copy of `env` with the SDLC_* fallbacks applied; the caller's object is not changed. */
function withLegacy(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return applyLegacyEnv({ ...env });
}

/** Relative STRAND_CONFIG_DIR values already warned about, so each is reported once per process. */
const warnedConfigDirs = new Set<string>();

/** The per-platform user config folder that holds the `<name>` folder. */
function userConfigFile(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string, name: string): string {
  const p = pathFor(platform);
  if (platform === 'win32') return p.join(env.APPDATA ?? p.join(home, 'AppData', 'Roaming'), name, 'config.json');
  if (platform === 'darwin') return p.join(home, 'Library', 'Application Support', name, 'config.json');
  return p.join(env.XDG_CONFIG_HOME || p.join(home, '.config'), name, 'config.json');
}

/**
 * The Strand config file. `STRAND_CONFIG_DIR` (an absolute folder) wins: the file is `<dir>/config.json`, and the
 * cockpit's state sits beside it. It moves the config without faking `APPDATA` or `XDG_CONFIG_HOME`, which
 * child processes (Claude Code in a cockpit terminal) would inherit. A relative value is ignored with one
 * warning line. Otherwise `strand/config.json` in the per-platform user config folder.
 */
export function configPath(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  const p = pathFor(platform);
  const dir = withLegacy(env).STRAND_CONFIG_DIR;
  if (dir) {
    if (p.isAbsolute(dir)) return p.join(dir, 'config.json');
    if (!warnedConfigDirs.has(dir)) {
      warnedConfigDirs.add(dir);
      console.error(`warning: STRAND_CONFIG_DIR ${dir} is not a full path, so it is not used.`);
    }
  }
  return userConfigFile(platform, env, home, 'strand');
}

/**
 * The folder for one cockpit's own state: its work queue and session host. That is the folder of
 * `config.json`, or its `dev` folder when `STRAND_DEV` is `1` (set by an unpacked desktop app), so a cockpit run from
 * a checkout never shares the installed one's queue or host. `config.json` and the tracker stay shared.
 */
export function stateDirOf(configDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  return env.STRAND_DEV === '1' ? pathFor(platform).join(configDir, 'dev') : configDir;
}

/** `stateDirOf` for the folder of this environment's `config.json`. */
export function stateDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, home: string): string {
  return stateDirOf(pathFor(platform).dirname(configPath(platform, env, home)), env, platform);
}

/**
 * Where the config lived before the rename to Strand: `sdlc/config.json` in the user config folder. Undefined
 * when a config dir override is in force, since that folder was never renamed.
 */
export function legacyConfigPath(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string | undefined {
  const file = configPath(platform, env, home);
  const legacy = userConfigFile(platform, env, home, 'sdlc');
  return file === userConfigFile(platform, env, home, 'strand') ? legacy : undefined;
}

/**
 * The user's home folder from the env being used, so a test's sandboxed HOME or USERPROFILE is honoured
 * in-process: USERPROFILE then HOME on win32, HOME elsewhere, else the OS home.
 */
export function homeDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const envHome = platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME;
  return envHome || os.homedir();
}

function resolve(opts: ConfigOptions) {
  const platform = opts.platform ?? process.platform;
  const env = withLegacy(opts.env ?? process.env);
  const home = opts.home ?? homeDir(env, platform);
  return { platform, env, home, file: configPath(platform, env, home), p: pathFor(platform) };
}

/**
 * A setting that must never stop Strand from starting: the env value, else the file value, else the default. An invalid value is
 * ignored with one warning line on stderr and the default is used.
 */
function lenientSetting(
  key: string,
  envName: string,
  env: NodeJS.ProcessEnv,
  raw: Record<string, unknown>,
  file: string,
  valid: (v: unknown) => boolean,
  problem: string,
  fallback: string,
): string {
  const fromEnv = env[envName];
  const value = fromEnv || raw[key];
  if (value === undefined || value === '') return fallback;
  if (valid(value)) return value as string;
  const what = fromEnv ? `${envName} "${value}"` : `${key} "${String(value)}" in ${file}`;
  console.error(`warning: ${what} ${problem}. Strand uses ${fallback}.`);
  return fallback;
}

/**
 * How branches are made: the env, else the file, else what this person had. An unknown value is ignored with a warning,
 * so the next one in that order counts. Without a choice, someone new gets git worktrees. Everyone else was on GitButler
 * and stays there: a config file with no `branches`, or with a value nobody knows, is from someone who used Strand before.
 */
function branchModeOf(env: NodeJS.ProcessEnv, raw: Record<string, unknown>, file: string, firstRun: () => boolean): BranchMode {
  const unknown = (what: string) => console.error(`warning: ${what} is not one of ${BRANCH_MODES.join(', ')}, so it is not used.`);
  if (isBranchMode(env.STRAND_BRANCHES)) return env.STRAND_BRANCHES;
  if (env.STRAND_BRANCHES) unknown(`STRAND_BRANCHES "${env.STRAND_BRANCHES}"`);
  if (isBranchMode(raw.branches)) return raw.branches;
  if (raw.branches !== undefined && raw.branches !== '') unknown(`branches ${JSON.stringify(raw.branches)} in ${file}`);
  if (Object.keys(raw).length > 0) return 'gitbutler';
  if (firstRun()) return DEFAULT_BRANCHES;
  // The first start of the app saves the choice before it makes a tracker. Both may have happened since `raw` was read.
  const now = readRawConfig(file).branches;
  return isBranchMode(now) ? now : 'gitbutler';
}

/** Whether nobody has used Strand here yet, as far as the files tell (ADR 0056). Reads only. */
export function isFirstRun(opts: ConfigOptions = {}): boolean {
  const { platform, env, home, file, p } = resolve(opts);
  const workspace = env.STRAND_WORKSPACE || undefined;
  return neverUsed({
    configFile: file,
    legacyConfigFile: legacyConfigPath(platform, env, home),
    trackers: [appTrackerDir(platform, env, home), ...(workspace ? [p.join(workspace, 'tracker')] : [])],
    workspace,
    p,
  });
}

/** Copy the pre-rename config to `file` when `file` is missing and the old one exists. The old file is kept. */
function adoptLegacyConfig(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string, file: string): void {
  const legacy = legacyConfigPath(platform, env, home);
  if (!legacy || existsSync(file) || !existsSync(legacy)) return;
  mkdirSync(pathFor(platform).dirname(file), { recursive: true });
  copyFileSync(legacy, file);
}

/** The config file itself cannot be used: the reason is shown, and nothing is written over it. */
export class ConfigFileError extends Error {}

/** The config file's JSON object as written, `{}` when the file is missing. A file that is not a JSON object throws. */
export function readRawConfig(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new ConfigFileError(`Strand cannot read its config file ${file}. ${sentence((e as Error).message)}`);
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('It is not a JSON object.');
    }
    return parsed as Record<string, unknown>;
  } catch (e) {
    throw new ConfigFileError(`The config file ${file} is not valid JSON. Correct it, or delete it to start again. ${sentence((e as Error).message)}`);
  }
}

export function loadConfig(opts: ConfigOptions = {}): Config {
  const { platform, env, home, file, p } = resolve(opts);
  adoptLegacyConfig(platform, env, home, file);
  return configOf(readRawConfig(file), opts);
}

/** The config that `raw`, the object of a config file, gives here. Throws for a value that is never guessed. */
export function configOf(raw: Record<string, unknown>, opts: ConfigOptions = {}): Config {
  const { platform, env, home, file, p } = resolve(opts);

  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
  const defaultRoot = platform === 'win32' ? 'C:\\dev' : p.join(home, 'dev');
  const namedRoot = env.STRAND_WORKSPACE || str(raw.workspaceRoot);
  const workspaceRoot = namedRoot || defaultRoot;
  // With a workspace named (env or file), derived dirs follow it unless the file sets them explicitly. With none,
  // as on a fresh desktop install, the tracker sits beside the config file, where the cockpit creates it.
  const trackerDir = str(raw.trackerDir) ?? (namedRoot ? p.join(namedRoot, 'tracker') : appTrackerDir(platform, env, home));
  const docsRepo = str(raw.docsRepo) ?? p.join(workspaceRoot, 'docs');
  const giteaUrl = env.STRAND_GITEA_URL || str(raw.giteaUrl);

  const wipRaw = (raw.wip && typeof raw.wip === 'object' ? raw.wip : {}) as Record<string, unknown>;
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

  const vcsRaw = env.STRAND_ARTEFACTS_VCS || raw.artefactsVcs;
  const artefactsVcs =
    vcsRaw === undefined ? 'none' : parseArtefactsVcs(vcsRaw, env.STRAND_ARTEFACTS_VCS ? 'STRAND_ARTEFACTS_VCS' : file);

  const modeRaw = env.STRAND_WIP_MODE || wipRaw.mode;
  const mode = modeRaw === undefined ? 'warn' : parseWipMode(modeRaw, env.STRAND_WIP_MODE ? 'STRAND_WIP_MODE' : file);
  const branchPrefix = env.STRAND_BRANCH_PREFIX || str(raw.branchPrefix);
  const claudePath = env.STRAND_CLAUDE_PATH || str(raw.claudePath);
  const butPath = env.STRAND_BUT_PATH || str(raw.butPath);
  const ghPath = env.STRAND_GH_PATH || str(raw.ghPath);
  const claudeModel = lenientSetting('claudeModel', 'STRAND_CLAUDE_MODEL', env, raw, file, isClaudeModel, 'is not a valid model name', DEFAULT_CLAUDE_MODEL);
  const claudeEffort = lenientSetting(
    'claudeEffort', 'STRAND_CLAUDE_EFFORT', env, raw, file, isClaudeEffort,
    `is not one of ${[...CLAUDE_EFFORTS, CLAUDE_DEFAULT].join(', ')}`, DEFAULT_CLAUDE_EFFORT,
  );

  const branches = branchModeOf(env, raw, file, () => isFirstRun(opts));

  const onOff = (key: string, envName: string) =>
    lenientSetting(key, envName, env, raw, file, (v) => (NEWS_MODES as readonly unknown[]).includes(v), `is not one of ${NEWS_MODES.join(', ')}`, 'on') as NewsMode;
  const prNews = onOff('prNews', 'STRAND_PR_NEWS');

  const permissionRaw = env.STRAND_CLAUDE_PERMISSION_MODE || raw.claudePermissionMode;
  const claudePermissionMode = permissionRaw === undefined
    ? CLAUDE_DEFAULT
    : parseClaudePermissionMode(permissionRaw, env.STRAND_CLAUDE_PERMISSION_MODE ? 'STRAND_CLAUDE_PERMISSION_MODE' : file);

  const cockpitRaw = (raw.cockpit && typeof raw.cockpit === 'object' ? raw.cockpit : {}) as Record<string, unknown>;
  const sessionsRaw = env.STRAND_COCKPIT_MAX_SESSIONS || cockpitRaw.maxSessions;
  const maxSessions =
    sessionsRaw === undefined ? 4 : parseMaxSessions(sessionsRaw, env.STRAND_COCKPIT_MAX_SESSIONS ? 'STRAND_COCKPIT_MAX_SESSIONS' : file);

  const cfg: Config = {
    workspaceRoot,
    trackerDir,
    docsRepo,
    wip: { build: num(wipRaw.build, 3), review: num(wipRaw.review, 3), mode },
    artefactsVcs,
    branches,
    prNews,
    ...(Object.fromEntries(SWITCH_KEYS.map((k) => [k, onOff(k, ENV_PREFIX + SWITCHES[k])])) as Record<SwitchKey, NewsMode>),
    claudeModel,
    claudeEffort,
    claudePermissionMode,
    cockpit: { maxSessions },
  };
  if (giteaUrl) cfg.giteaUrl = giteaUrl;
  if (branchPrefix) cfg.branchPrefix = branchPrefix;
  if (claudePath) cfg.claudePath = claudePath;
  if (butPath) cfg.butPath = butPath;
  if (ghPath) cfg.ghPath = ghPath;
  return cfg;
}

/**
 * The tracker a fresh install uses, `tracker` beside the config file, when the config names no tracker and no
 * workspace. The cockpit creates it on start; it never creates a tracker the engineer named.
 */
export function appTrackerDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  const p = pathFor(platform);
  return p.join(p.dirname(configPath(platform, env, home)), 'tracker');
}

/** Strand's own tools folder, `tools` beside the config file: first-run setup unpacks `gh` there (ADR 0029). */
export function toolsDir(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string {
  const p = pathFor(platform);
  return p.join(p.dirname(configPath(platform, env, home)), 'tools');
}

/** What `addToolDirs` put at the front of PATH: how long it is, and the hash of the PATH it made. */
const ADDED_ENV = 'STRAND_TOOL_DIRS';

/**
 * Put the folders of the configured tool programs (`claudePath`, `butPath`, `ghPath`) at the front of `env`'s
 * PATH, so `run('but')`, `run('gh')` and every child (a cockpit terminal's Claude Code) find them. Changes
 * `env` in place; a path that is not absolute is left alone. So is a folder that is on PATH, unless another program of
 * the same name comes before it: `/usr/bin` at the front would put its node before the user's own.
 *
 * What an earlier call added goes first, also one by the process this environment came from: the session host keeps the
 * PATH it started with, and each `strand work` in it reads the settings again. Only a PATH that is still as we made it
 * is taken apart. All of any other is the user's own.
 */
export function addToolDirs(env: NodeJS.ProcessEnv, cfg: Pick<Config, 'claudePath' | 'butPath' | 'ghPath'>, platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = existsSync): void {
  const win = platform === 'win32';
  const p = pathFor(platform);
  const key = win ? (Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path') : 'PATH';
  const sep = win ? ';' : ':';
  const hash = (v: string) => createHash('sha256').update(v).digest('hex').slice(0, 16);
  const now = env[key] ?? '';
  const [length, made] = (env[ADDED_ENV] ?? '').split(' ');
  const own = made === hash(now) ? now.slice(Number(length)) : now;

  const norm = (d: string) => (win ? d.replace(/[\\/]+$/, '').toLowerCase() : d.replace(/\/+$/, ''));
  const ownDirs = own.split(sep).filter(Boolean);
  const endings = win ? ['.exe', '.cmd', '.bat', '.com'] : [''];
  /** Whether PATH as it is finds the program `exe` first. */
  const found = (exe: string): boolean => {
    const at = ownDirs.findIndex((d) => norm(d) === norm(p.dirname(exe)));
    const name = win ? p.parse(exe).name : p.basename(exe);
    return at >= 0 && !ownDirs.slice(0, at).some((d) => endings.some((e) => exists(p.join(d, name + e))));
  };
  const dirs: string[] = [];
  for (const exe of [cfg.claudePath, cfg.butPath, cfg.ghPath]) {
    if (!exe || !p.isAbsolute(exe) || found(exe)) continue;
    const dir = p.dirname(exe);
    if (!dirs.some((d) => norm(d) === norm(dir))) dirs.push(dir);
  }
  // No separator before nothing: an empty entry is the current folder.
  const added = dirs.join(sep) + (dirs.length && own ? sep : '');
  if (added || own !== now) env[key] = added + own;
  if (added) env[ADDED_ENV] = `${added.length} ${hash(added + own)}`;
  else delete env[ADDED_ENV];
}

export function saveConfig(cfg: StoredConfig, opts: ConfigOptions = {}): void {
  const { file, p } = resolve(opts);
  mkdirSync(p.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(cfg, null, 2) + '\n');
}
