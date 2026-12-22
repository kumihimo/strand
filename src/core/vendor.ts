// The tools the packaged app carries (ADR 0031): Node, bd and git in `vendor/` under the plugin root, which is
// `resources/app` in the app and the plugin's own folder in Claude Code's cache. A tool resolves to its file
// there when it exists and to its bare name (PATH) otherwise, so a checkout keeps using PATH.
import { existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { run, type RunOptions, type RunResult } from './exec.ts';

export type Vendored = 'node' | 'bd' | 'git';

/** A tool to run: its command, the env it needs on top of the caller's, and whether it is the bundled copy. */
export type Resolved = { cmd: string; env: Record<string, string>; bundled: boolean };

export type ResolveOptions = {
  /** The plugin root, the folder that holds `vendor/`. */
  root?: string;
  platform?: NodeJS.Platform;
  /** The env the tool will run under (for the user's own git settings and the PATH key). */
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
};

/** The plugin root: two folders up from this file (`src/core/`). */
export const PLUGIN_ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));

/** The manifest platform key for this OS and CPU. Strand bundles tools for x64 Windows and Linux only. */
export function vendorPlatform(platform: NodeJS.Platform = process.platform, arch: string = process.arch): 'linux-x64' | 'win-x64' {
  if (platform === 'linux' && arch === 'x64') return 'linux-x64';
  if (platform === 'win32' && arch === 'x64') return 'win-x64';
  throw new Error(`no bundled tools for ${platform}-${arch}`);
}

const isFile = (p: string): boolean => {
  try {
    return existsSync(p) && statSync(p).isFile();
  } catch {
    return false;
  }
};

/** The bundled executable of each tool, under `<root>/vendor/`. */
export function vendorExe(name: Vendored, root: string, platform: NodeJS.Platform): string {
  const win = platform === 'win32';
  const v = path.join(root, 'vendor');
  switch (name) {
    case 'node':
      return path.join(v, 'node', win ? 'node.exe' : 'node');
    case 'bd':
      return path.join(v, 'bd', win ? 'bd.exe' : 'bd');
    case 'git':
      return win ? path.join(v, 'git', 'cmd', 'git.exe') : path.join(v, 'git', 'bin', 'git');
  }
}

const pathKey = (env: NodeJS.ProcessEnv, win: boolean): string =>
  win ? (Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'Path') : 'PATH';

/**
 * The env dugite-native's git needs when it runs from a folder it was not built for (as dugite sets it): its
 * exec path, and on Linux its system gitconfig, templates, prefix and CA bundle. The user's own
 * `GIT_CONFIG_SYSTEM` and `GIT_SSL_CAINFO` win. On Windows its ucrt64 folders go on the front of PATH.
 */
function gitEnv(dir: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): Record<string, string> {
  if (platform === 'win32') {
    const key = pathKey(env, true);
    const rest = env[key];
    const front = [path.join(dir, 'ucrt64', 'bin'), path.join(dir, 'ucrt64', 'usr', 'bin')];
    return { GIT_EXEC_PATH: path.join(dir, 'ucrt64', 'libexec', 'git-core'), [key]: [...front, ...(rest ? [rest] : [])].join(';') };
  }
  const out: Record<string, string> = { GIT_EXEC_PATH: path.join(dir, 'libexec', 'git-core') };
  if (!env.GIT_CONFIG_SYSTEM) out.GIT_CONFIG_SYSTEM = path.join(dir, 'etc', 'gitconfig');
  out.GIT_TEMPLATE_DIR = path.join(dir, 'share', 'git-core', 'templates');
  if (platform === 'linux') {
    out.PREFIX = dir;
    if (!env.GIT_SSL_CAINFO) out.GIT_SSL_CAINFO = path.join(dir, 'ssl', 'cacert.pem');
  }
  return out;
}

/** The bundled tool when its file is in `vendor/`, else the bare name from PATH. */
export function resolveTool(name: Vendored, o: ResolveOptions = {}): Resolved {
  const root = o.root ?? PLUGIN_ROOT;
  const platform = o.platform ?? process.platform;
  const exists = o.exists ?? isFile;
  const exe = vendorExe(name, root, platform);
  if (!exists(exe)) return { cmd: name, env: {}, bundled: false };
  const env = name === 'git' ? gitEnv(path.join(root, 'vendor', 'git'), platform, o.env ?? process.env) : {};
  return { cmd: exe, env, bundled: true };
}

/**
 * The env every bd Strand starts runs with, its own and a session's: bd's anonymous usage metrics off. bd sends
 * them by default unless its user config or `BD_DISABLE_METRICS` says otherwise, and Strand sends nothing.
 */
export const BD_ENV: Readonly<Record<string, string>> = { BD_DISABLE_METRICS: '1' };

/** The env a tool needs from Strand whichever copy runs: bd's is BD_ENV, the others none. */
export function toolEnv(name: Vendored): Record<string, string> {
  return name === 'bd' ? { ...BD_ENV } : {};
}

/**
 * Run a tool Strand may carry: the bundled copy when there is one, with its env under the caller's `env`.
 * Everything else is `run()`. bd always gets BD_ENV, over the caller's `env`.
 */
export function runTool(name: Vendored, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  const t = resolveTool(name);
  if (!t.bundled) return run(name, args, { ...opts, env: { ...opts.env, ...toolEnv(name) } });
  return run(t.cmd, args, { ...opts, env: { ...t.env, ...opts.env, ...toolEnv(name) } });
}

/**
 * The PATH for a Claude session Strand starts, as `{ <PATH key>: value }`: the folders of the bundled Node and bd
 * at the front, since the plugin's commands and skill run `node` and `bd -C ...` (ADR 0031). `{}` when neither is
 * bundled. git on PATH stays the user's own; with `git`, a session that needs git and has none on PATH gets the
 * bundled one, behind everything else (ADR 0043).
 */
export function bundledSessionPath(env: NodeJS.ProcessEnv, o: Omit<ResolveOptions, 'env'> = {}, git = false): Record<string, string> {
  const platform = o.platform ?? process.platform;
  const front = (['node', 'bd'] as const)
    .map((name) => resolveTool(name, { ...o, platform, env }))
    .filter((t) => t.bundled)
    .map((t) => path.dirname(t.cmd));
  const win = platform === 'win32';
  const key = pathKey(env, win);
  const sep = win ? ';' : ':';
  const rest = env[key];
  const own = rest ? [rest] : [];
  const exists = o.exists ?? isFile;
  const lacksGit = git && !(rest ?? '').split(sep).some((d) => d !== '' && exists(path.join(d, win ? 'git.exe' : 'git')));
  const g = lacksGit ? resolveTool('git', { ...o, platform, env }) : undefined;
  if (!g?.bundled) return front.length === 0 ? {} : { [key]: [...front, ...own].join(sep) };
  // On Windows its env brings a PATH with its own folders in front of the engineer's.
  return { ...g.env, [key]: [...front, ...(g.env[key] ? [g.env[key]] : own), path.dirname(g.cmd)].join(sep) };
}
