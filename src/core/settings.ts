import { linkSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import {
  ARTEFACTS_VCS, BRANCH_MODES, DEFAULT_BRANCHES, ENV_PREFIX, LEGACY_ENV_PREFIX, NEWS_MODES, SWITCHES, SWITCH_KEYS, WIP_MODES, configPath, homeDir, isBranchMode, configOf, isFirstRun, loadConfig, readRawConfig,
  type BranchMode, type Config, type ConfigOptions, type SwitchKey,
} from './config.ts';
import { CLAUDE_DEFAULT, CLAUDE_EFFORTS, CLAUDE_PERMISSION_MODES, DEFAULT_CLAUDE_EFFORT, DEFAULT_CLAUDE_MODEL, isClaudeEffort, isClaudeModel } from './naming.ts';

/**
 * The Settings screen's view of `config.json` (ADR 0028). One writer for every caller: values are checked here
 * and written atomically; env overrides are reported and never written.
 */

export type SettingKind = 'path' | 'url' | 'text' | 'number' | 'choice';

type Spec = {
  key: string;
  label: string;
  kind: SettingKind;
  /** The env variable, without its prefix, that overrides the file (`STRAND_<env>`, or the same name under LEGACY_ENV_PREFIX). */
  env?: string;
  /** Read once when the cockpit starts, so a change applies after a restart. */
  restart: boolean;
  choices?: readonly string[];
  /** What applies when nothing sets it, where that is always the same. */
  default?: string | number;
  /** Why a value is refused, or undefined when it is fine. Only called for a value that is not empty. */
  check: (v: unknown, p: typeof path.posix) => string | undefined;
  effective: (c: Config) => string | number | undefined;
};

const MAX_PATH = 1024;
const CONTROL = /[\u0000-\u001f\u007f]/;
const BRANCH_PREFIX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

function absPath(v: unknown, p: typeof path.posix): string | undefined {
  if (typeof v !== 'string') return 'Give a text.';
  if (v.length > MAX_PATH) return `Use at most ${MAX_PATH} characters.`;
  if (CONTROL.test(v)) return 'Remove the control characters.';
  if (!p.isAbsolute(v)) return 'Give the full path, from the root or the drive.';
  return undefined;
}

function existingFile(v: unknown, p: typeof path.posix): string | undefined {
  const bad = absPath(v, p);
  if (bad) return bad;
  try {
    if (statSync(v as string).isFile()) return undefined;
    return 'This is a folder. Give the path of the file.';
  } catch {
    return 'There is no file at this path.';
  }
}

function httpUrl(v: unknown): string | undefined {
  if (typeof v !== 'string' || v.length > 2048 || CONTROL.test(v)) return 'Give an address that starts with http:// or https://.';
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return 'Give an address that starts with http:// or https://.';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Give an address that starts with http:// or https://.';
  if (u.username || u.password) return 'Leave the user name and password out of the address.';
  return undefined;
}

const wholeNumber = (min: number, max: number) => (v: unknown) =>
  typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? undefined : `Give a whole number from ${min} to ${max}.`;

const oneOf = (choices: readonly string[]) => (v: unknown) =>
  typeof v === 'string' && choices.includes(v) ? undefined : `Use one of ${choices.join(', ')}.`;

const EFFORTS = [...CLAUDE_EFFORTS, CLAUDE_DEFAULT];

const SWITCH_LABELS: Record<SwitchKey, string> = {
  notifyApproval: 'A spec waits for your approval',
  notifyFailed: 'A session, a review or CI fails',
  notifyReview: 'A bead is ready for review',
  tray: 'Stay in the tray when the window closes',
};

const SPECS: readonly Spec[] = [
  { key: 'workspaceRoot', label: 'Workspace folder', kind: 'path', env: 'WORKSPACE', restart: true, check: absPath, effective: (c) => c.workspaceRoot },
  { key: 'trackerDir', label: 'Tracker folder', kind: 'path', restart: true, check: absPath, effective: (c) => c.trackerDir },
  { key: 'docsRepo', label: 'Docs folder', kind: 'path', restart: true, check: absPath, effective: (c) => c.docsRepo },
  { key: 'giteaUrl', label: 'Gitea address', kind: 'url', env: 'GITEA_URL', restart: true, check: httpUrl, effective: (c) => c.giteaUrl },
  { key: 'wip.build', label: 'Limit for Build', kind: 'number', default: 3, restart: false, check: wholeNumber(1, 99), effective: (c) => c.wip.build },
  { key: 'wip.review', label: 'Limit for Review', kind: 'number', default: 3, restart: false, check: wholeNumber(1, 99), effective: (c) => c.wip.review },
  { key: 'wip.mode', label: 'When a limit is reached', kind: 'choice', default: 'warn', choices: WIP_MODES, env: 'WIP_MODE', restart: false, check: oneOf(WIP_MODES), effective: (c) => c.wip.mode },
  { key: 'artefactsVcs', label: 'Version control for artefacts', kind: 'choice', default: 'none', choices: ARTEFACTS_VCS, env: 'ARTEFACTS_VCS', restart: false, check: oneOf(ARTEFACTS_VCS), effective: (c) => c.artefactsVcs },
  { key: 'branches', label: 'Branches', kind: 'choice', choices: BRANCH_MODES, env: 'BRANCHES', restart: false, check: oneOf(BRANCH_MODES), effective: (c) => c.branches },
  {
    key: 'branchPrefix', label: 'Branch prefix', kind: 'text', env: 'BRANCH_PREFIX', restart: false,
    check: (v) => (typeof v === 'string' && BRANCH_PREFIX.test(v) ? undefined : 'Start with a letter or digit, then letters, digits, ".", "_" or "-". At most 40.'),
    effective: (c) => c.branchPrefix,
  },
  { key: 'prNews', label: 'Pull request news', kind: 'choice', default: 'on', choices: NEWS_MODES, env: 'PR_NEWS', restart: false, check: oneOf(NEWS_MODES), effective: (c) => c.prNews },
  { key: 'claudePath', label: 'Claude Code path', kind: 'path', env: 'CLAUDE_PATH', restart: false, check: existingFile, effective: (c) => c.claudePath },
  { key: 'butPath', label: 'GitButler path', kind: 'path', env: 'BUT_PATH', restart: false, check: existingFile, effective: (c) => c.butPath },
  { key: 'ghPath', label: 'GitHub CLI path', kind: 'path', env: 'GH_PATH', restart: false, check: existingFile, effective: (c) => c.ghPath },
  {
    key: 'claudeModel', label: 'Model', kind: 'text', default: DEFAULT_CLAUDE_MODEL, env: 'CLAUDE_MODEL', restart: false,
    check: (v) => (isClaudeModel(v) ? undefined : 'Give a model alias or id, or default.'),
    effective: (c) => c.claudeModel,
  },
  {
    key: 'claudeEffort', label: 'Effort', kind: 'choice', default: DEFAULT_CLAUDE_EFFORT, choices: EFFORTS, env: 'CLAUDE_EFFORT', restart: false,
    check: (v) => (isClaudeEffort(v) ? undefined : `Use one of ${EFFORTS.join(', ')}.`),
    effective: (c) => c.claudeEffort,
  },
  {
    key: 'claudePermissionMode', label: 'Permission mode', kind: 'choice', default: CLAUDE_DEFAULT, choices: CLAUDE_PERMISSION_MODES,
    env: 'CLAUDE_PERMISSION_MODE', restart: false, check: oneOf(CLAUDE_PERMISSION_MODES), effective: (c) => c.claudePermissionMode,
  },
  ...SWITCH_KEYS.map((key): Spec => ({
    key, label: SWITCH_LABELS[key], kind: 'choice', default: 'on', choices: NEWS_MODES, env: SWITCHES[key], restart: false, check: oneOf(NEWS_MODES), effective: (c) => c[key],
  })),
  { key: 'cockpit.maxSessions', label: 'Sessions at once', kind: 'number', default: 4, env: 'COCKPIT_MAX_SESSIONS', restart: false, check: wholeNumber(1, 32), effective: (c) => c.cockpit.maxSessions },
];

export const SETTING_KEYS: readonly string[] = SPECS.map((s) => s.key);

export type SettingField = {
  key: string;
  label: string;
  kind: SettingKind;
  choices?: readonly string[];
  /** What applies when nothing sets it, where that is always the same. */
  default?: string | number;
  /** What config.json holds, as written; undefined when the key is absent. */
  file: unknown;
  /** The value in force: the env override, else the file, else the default. */
  effective: string | number | undefined;
  /** The env variable that overrides the file; the field is read-only while it is set. */
  envVar?: string;
  restart: boolean;
  /** Why Strand cannot use the value of the file. `effective` is then what applies without it. */
  bad?: string;
  /** It was changed since the app started, which still runs with the old value. */
  waits?: true;
};

export type SettingsView = { path: string; fields: SettingField[] };

/** Refused settings: a message per field key, or a body-level message in `message`. Nothing was written. */
export class SettingsError extends Error {
  readonly fields: Record<string, string>;
  constructor(message: string, fields: Record<string, string> = {}) {
    super(message);
    this.name = 'SettingsError';
    this.fields = fields;
  }
}

function where(opts: ConfigOptions) {
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const home = opts.home ?? homeDir(env, platform);
  return { platform, env, file: configPath(platform, env, home), p: platform === 'win32' ? path.win32 : path.posix };
}

function envVarOf(spec: Spec, env: NodeJS.ProcessEnv): string | undefined {
  if (!spec.env) return undefined;
  for (const name of [ENV_PREFIX + spec.env, LEGACY_ENV_PREFIX + spec.env]) if (env[name]) return name;
  return undefined;
}

function getIn(raw: Record<string, unknown>, key: string): unknown {
  const [head, tail] = key.split('.') as [string, string | undefined];
  if (tail === undefined) return raw[head];
  const inner = raw[head];
  return inner && typeof inner === 'object' && !Array.isArray(inner) ? (inner as Record<string, unknown>)[tail] : undefined;
}

function setIn(raw: Record<string, unknown>, key: string, value: unknown): void {
  const [head, tail] = key.split('.') as [string, string | undefined];
  if (tail === undefined) {
    if (value === undefined) delete raw[head];
    else raw[head] = value;
    return;
  }
  const cur = raw[head];
  const inner: Record<string, unknown> = cur && typeof cur === 'object' && !Array.isArray(cur) ? { ...(cur as Record<string, unknown>) } : {};
  if (value === undefined) delete inner[tail];
  else inner[tail] = value;
  if (Object.keys(inner).length) raw[head] = inner;
  else delete raw[head];
}

/**
 * The values of a config file that keep Strand from starting, by setting, each with what it has to be. Throws where a
 * variable has such a value: no file can put that right.
 */
function badValues(raw: Record<string, unknown>, opts: ConfigOptions): Record<string, string> {
  try {
    configOf(raw, opts);
    return {};
  } catch {
    configOf({}, opts);
  }
  const { env, p } = where(opts);
  const bad: Record<string, string> = {};
  for (const s of SPECS) {
    const value = getIn(raw, s.key);
    if (value === undefined || envVarOf(s, env)) continue;
    const only = {};
    setIn(only, s.key, value);
    try {
      configOf(only, opts);
    } catch {
      bad[s.key] = s.check(value, p) ?? 'Strand cannot use this value.';
    }
  }
  return bad;
}

/** Every setting with its file value, effective value, env override and restart flag. */
export function readSettings(opts: ConfigOptions = {}): SettingsView {
  const { env, file } = where(opts);
  // Takes over a config of the old name first.
  let cfg: Config | undefined;
  try {
    cfg = loadConfig(opts);
  } catch {
    // A file that cannot be read throws again here. One with a bad value is shown, so that it can be corrected.
  }
  const raw = readRawConfig(file);
  const bad = cfg ? {} : badValues(raw, opts);
  if (!cfg) {
    const usable = structuredClone(raw);
    for (const key of Object.keys(bad)) setIn(usable, key, undefined);
    cfg = configOf(usable, opts);
  }
  const used = cfg;
  return {
    path: file,
    fields: SPECS.map((s) => {
      const f: SettingField = { key: s.key, label: s.label, kind: s.kind, file: getIn(raw, s.key), effective: s.effective(used), restart: s.restart };
      if (s.choices) f.choices = s.choices;
      if (s.default !== undefined) f.default = s.default;
      const envVar = envVarOf(s, env);
      if (envVar) f.envVar = envVar;
      if (bad[s.key]) f.bad = bad[s.key];
      return f;
    }),
  };
}

/**
 * Apply `patch` (setting key to value; `''` or `null` removes the key, so the default applies) to config.json.
 * Every value is checked first, and that Strand can start with the result; on any problem nothing is written. Where the
 * file has several values it cannot use, a save that corrects one of them is taken. Keys the file holds that are not settings
 * are kept. The file is replaced atomically: a temp file in the same folder, then a rename.
 *
 * `branches` is never removed: a file without it is from someone who used Strand before there was a default (ADR 0056).
 * Emptied, it is written as the default. The first file of someone new has what is in force.
 */
export function writeSettings(patch: Record<string, unknown>, opts: ConfigOptions = {}): SettingsView {
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) throw new SettingsError('The settings must be an object.');
  const { env, file, p } = where(opts);
  const specs = new Map(SPECS.map((s) => [s.key, s]));
  // Never echo an unknown key: it is whatever the caller sent.
  if (Object.keys(patch).some((k) => !specs.has(k))) throw new SettingsError('Unknown setting.');

  const problems: Record<string, string> = {};
  const changes: [string, unknown][] = [];
  for (const [key, value] of Object.entries(patch)) {
    const spec = specs.get(key) as Spec;
    const envVar = envVarOf(spec, env);
    if (envVar) {
      problems[key] = `${envVar} sets this. Unset it to change it here.`;
      continue;
    }
    if (value === '' || value === null) {
      changes.push([key, key === 'branches' ? DEFAULT_BRANCHES : undefined]);
      continue;
    }
    const bad = spec.check(value, p);
    if (bad) problems[key] = bad;
    else changes.push([key, value]);
  }
  if (Object.keys(problems).length) throw new SettingsError('A setting has a value Strand cannot use.', problems);

  // Asked before the read: the app may save the choice and make a tracker between the two.
  const firstRun = isFirstRun(opts);
  const raw = readRawConfig(file);
  if (firstRun && raw.branches === undefined) raw.branches = firstChoice(opts);
  const before = badValues(raw, opts);
  for (const [key, value] of changes) setIn(raw, key, value);
  const [left, ...more] = Object.keys(badValues(raw, opts));
  if (left && more.length + 1 >= Object.keys(before).length) {
    throw new SettingsError(`${specs.get(left)!.label} is ${JSON.stringify(getIn(raw, left)).slice(0, 60)} in the config file, which Strand cannot use. Correct that first.`);
  }
  writeAtomic(file, JSON.stringify(raw, null, 2) + '\n');
  return readSettings(opts);
}

/** What someone new has in force: `STRAND_BRANCHES` where it is set, so that unsetting it later moves nothing, else the default. */
function firstChoice({ env = process.env }: ConfigOptions): BranchMode {
  return isBranchMode(env.STRAND_BRANCHES) ? env.STRAND_BRANCHES : DEFAULT_BRANCHES;
}

/**
 * Save how branches are made for someone new, before anything else is made that would look like earlier use (ADR 0056).
 * It writes that one setting, and only where there is no config file: one that appears meanwhile wins. Returns whether it
 * wrote. Throws when the file cannot be written.
 */
export function saveFirstRun(opts: ConfigOptions = {}): boolean {
  if (!isFirstRun(opts)) return false;
  const { file } = where(opts);
  const text = JSON.stringify({ branches: firstChoice(opts) }, null, 2) + '\n';
  try {
    // A link to a finished file fails when the name is taken, and nobody ever reads half a file.
    viaTemp(file, text, (tmp) => linkSync(tmp, file));
    return true;
  } catch (e) {
    const { code, syscall } = e as NodeJS.ErrnoException;
    if (syscall !== 'link') throw e;
    if (code === 'EEXIST') return false;
  }
  // No links on this file system. Look again, then rename: only a config saved in this very moment could be lost.
  if (!isFirstRun(opts)) return false;
  writeAtomic(file, text);
  return true;
}

function writeAtomic(file: string, text: string): void {
  viaTemp(file, text, (tmp) => renameSync(tmp, file));
}

/** Write `text` to a temp file beside `file`, which `place` then puts there. The temp file goes, whatever happens. */
function viaTemp(file: string, text: string, place: (tmp: string) => void): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    place(tmp);
  } finally {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Held open by a virus scanner, say. It harms nothing.
    }
  }
}

/** `v` with a mark on each setting that `running`, the config the app started with, does not have yet. */
export function markWaiting(v: SettingsView, running: Config): SettingsView {
  const old = new Set(SPECS.filter((s) => s.restart && v.fields.some((f) => f.key === s.key && f.effective !== s.effective(running))).map((s) => s.key));
  return { ...v, fields: v.fields.map((f) => (old.has(f.key) ? { ...f, waits: true } : f)) };
}

/**
 * Copy the values that apply at once from `next` into `cfg`, in place, so every holder of `cfg` sees them.
 * The values marked `restart` (folders, Gitea) keep their start values.
 */
export function applyLiveSettings(cfg: Config, next: Config): void {
  cfg.wip = { ...next.wip };
  cfg.cockpit = { ...next.cockpit };
  cfg.artefactsVcs = next.artefactsVcs;
  cfg.branches = next.branches;
  cfg.prNews = next.prNews;
  for (const k of SWITCH_KEYS) cfg[k] = next[k];
  cfg.claudeModel = next.claudeModel;
  cfg.claudeEffort = next.claudeEffort;
  cfg.claudePermissionMode = next.claudePermissionMode;
  for (const k of ['branchPrefix', 'claudePath', 'butPath', 'ghPath'] as const) {
    if (next[k] === undefined) delete cfg[k];
    else cfg[k] = next[k];
  }
}
