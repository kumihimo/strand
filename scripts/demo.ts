/**
 * `npm run app:demo`: the dev desktop app on a fresh demo workspace in `<checkout>/.demo/` (RFC 0005 section 13).
 * The demo has its own config, tracker, Electron profile and so its own session host, which follows from the config
 * folder. If the demo's host is running, it asks whether to end its sessions and reset, or to open the existing demo.
 * HOME, APPDATA and XDG_CONFIG_HOME stay the engineer's: Claude Code in a demo session needs its sign-in.
 */
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { userInfo } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { DEFAULT_BRANCHES, LEGACY_ENV_PREFIX } from '../src/core/config.ts';
import { END_ANSWER_MS, type HostClient } from '../src/host/client.ts';
import { readHostFile } from '../src/host/hostfile.ts';
import { findHost } from '../src/host/launch.ts';
import { hostDir, hostFile } from '../src/host/paths.ts';
import { seedTracker } from './seed-demo.ts';

/** The strand checkout: the dev app's folder and the plugin each demo session loads. */
const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/[\\/]+$/, '');

/** Where the demo lives: everything in `<checkout>/.demo`. */
export type DemoPaths = { root: string; config: string; workspace: string; tracker: string; electron: string };

export function demoPaths(checkout: string): DemoPaths {
  const root = path.join(checkout, '.demo');
  return {
    root,
    config: path.join(root, 'config'),
    workspace: path.join(root, 'workspace'),
    tracker: path.join(root, 'tracker'),
    electron: path.join(root, 'electron'),
  };
}

/**
 * Variables that would point the demo at the real tracker, config or session host: bd's own, a cockpit session's
 * (the dev app's STRAND_DEV and its host pipe, id and token), and every pre-rename twin (LEGACY_ENV_PREFIX). ELECTRON_* goes too,
 * since ELECTRON_RUN_AS_NODE from a parent Electron would start Electron as plain Node.
 */
const STRIP = ['BEADS_DIR', 'BEADS_ACTOR', 'STRAND_DEV', 'STRAND_HOST_PIPE', 'STRAND_HOST_ID', 'STRAND_SESSION_TOKEN', 'STRAND_SESSION_ID', 'STRAND_BEAD_ID', 'STRAND_SPEC_FORMAT'];
const stripped = (k: string) => {
  const up = k.toUpperCase();
  return STRIP.includes(up) || up.startsWith(LEGACY_ENV_PREFIX) || up.startsWith('ELECTRON_');
};

/** The dev app's env for the demo: the engineer's, minus STRIP, plus the demo's config, workspace and profile. */
export function demoEnv(p: DemoPaths, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !stripped(k)));
  return {
    ...out,
    STRAND_CONFIG_DIR: p.config,
    STRAND_WORKSPACE: p.workspace,
    // Its own profile, so its own single-instance lock: the demo app runs beside the real one.
    STRAND_ELECTRON_PROFILE: p.electron,
    STRAND_NO_UPDATE: '1',
    // Sessions load the plugin from this checkout, so the slash commands and hooks work without setup.
    STRAND_PLUGIN_DIR: path.dirname(p.root),
  };
}

export type DemoOptions = {
  /** The checkout the demo lives in. */
  root: string;
  /** The engineer's env, which the app's env starts from. */
  env: NodeJS.ProcessEnv;
  /** Start the dev app with this env and resolve with its exit code. */
  launch: (env: NodeJS.ProcessEnv) => Promise<number>;
  /** Ask a yes or no question. */
  ask: (question: string) => Promise<boolean>;
  out: (line: string) => void;
  /** Fill the demo's tracker and workspace; the default is seed-demo.ts's seed. */
  seed?: (p: DemoPaths) => Promise<unknown>;
  /** A control connection to the demo's running host, if one answers; the default is src/host's. */
  findHost?: (configDir: string, env: NodeJS.ProcessEnv) => Promise<HostClient | undefined>;
  /** How long to wait for an ended host to go. */
  waitMs?: number;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Make `dir` the user's alone, with what is made in it later: it holds the demo's host.json and so the key that
 * drives its Claude sessions. On POSIX that is mode 0700. On Windows a mode does nothing and a checkout outside the
 * profile inherits its drive's ACL, which often lets Authenticated Users modify it: the folder drops what it
 * inherits and grants full control to the user, SYSTEM and Administrators only. Throws when that fails.
 */
export function makePrivate(dir: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): void {
  if (platform !== 'win32') {
    chmodSync(dir, 0o700);
    return;
  }
  const user = env.USERDOMAIN ? `${env.USERDOMAIN}\\${userInfo().username}` : userInfo().username;
  const icacls = path.join(env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows', 'System32', 'icacls.exe');
  const grants = [`${user}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'];
  const r = spawnSync(icacls, [dir, '/inheritance:r', '/grant:r', ...grants], { windowsHide: true, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`Cannot make ${dir} private: ${(r.stderr || r.stdout || String(r.error)).trim()}`);
}

/** Create or reset the demo and start the dev app on it. Resolves with the app's exit code. */
export async function runDemo(o: DemoOptions): Promise<number> {
  const p = demoPaths(o.root);
  const env = demoEnv(p, o.env);
  // The dev app sets STRAND_DEV=1, so its host lives in the demo config's dev folder.
  const hostEnv = { ...env, STRAND_DEV: '1' };
  const find = o.findHost ?? findHost;

  const host = await find(p.config, hostEnv);
  if (host) {
    let n = 0;
    try {
      const r = await host.request('list');
      n = Array.isArray(r.terminals) ? r.terminals.length : 0;
    } catch {
      // Ask anyway: the host answered.
    }
    if (!(await o.ask(`End the demo's ${n} session${n === 1 ? '' : 's'} and reset?`))) {
      host.close();
      o.out(`Opening the existing demo in ${p.root}`);
      return o.launch(env);
    }
    const pid = readHostFile(hostFile(hostDir(p.config, hostEnv)))?.pid;
    // End host answers once its sessions have ended, which takes longer than a request's default 10 s.
    await host.request('end', {}, END_ANSWER_MS).catch(() => undefined);
    host.close();
    await waitGone(p, hostEnv, find, pid, o.waitMs ?? 15_000);
  }

  try {
    rmSync(p.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch (e) {
    throw new Error(`Cannot remove ${p.root}: ${e instanceof Error ? e.message : String(e)}. Quit the demo app and run again.`);
  }
  mkdirSync(p.root, { recursive: true });
  makePrivate(p.root);
  for (const d of [p.config, p.workspace, p.electron]) mkdirSync(d, { recursive: true });
  o.out(`Seeding the demo in ${p.root}`);
  await (o.seed ?? seed)(p);
  writeFileSync(path.join(p.config, 'config.json'), `${JSON.stringify({ workspaceRoot: p.workspace, trackerDir: p.tracker, branches: DEFAULT_BRANCHES, tray: 'off' }, null, 2)}\n`);
  o.out('Starting the dev app on the demo');
  return o.launch(env);
}

/**
 * The default seed. bd and dolt keep user files in the home folder (bd's config and event queue, dolt's global
 * config), so the seed's bd and git calls get a home inside the demo: seeding writes nothing outside it.
 */
async function seed(p: DemoPaths): Promise<void> {
  const home = path.join(p.root, 'home');
  mkdirSync(home, { recursive: true });
  const moved = { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config') };
  const saved = Object.fromEntries(Object.keys(moved).map((k) => [k, process.env[k]]));
  Object.assign(process.env, moved);
  try {
    await seedTracker(p.tracker, path.join(p.workspace, 'orders-service'));
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Wait until the ended host no longer answers and its process has exited, so its files can be removed. */
async function waitGone(
  p: DemoPaths,
  env: NodeJS.ProcessEnv,
  find: NonNullable<DemoOptions['findHost']>,
  pid: number | undefined,
  ms: number,
): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    const c = await find(p.config, env);
    c?.close();
    if (!c && (pid === undefined || !pidAlive(pid))) return;
    if (Date.now() > end) throw new Error(`The demo's session host did not stop within ${ms / 1000} s${pid ? ` (pid ${pid})` : ''}`);
    await sleep(200);
  }
}

/**
 * Ask on the terminal; y or yes is a yes. When stdin is not a terminal nobody can answer, so it opens the existing
 * demo and says so.
 */
export async function askReset(
  question: string,
  o: { isTTY: boolean; input: NodeJS.ReadableStream; output?: NodeJS.WritableStream; out: (line: string) => void },
): Promise<boolean> {
  if (!o.isTTY) {
    o.out(`${question} stdin is not a terminal, so no: opening the existing demo. Run npm run app:demo in a terminal to reset it.`);
    return false;
  }
  const rl = createInterface({ input: o.input, output: o.output ?? process.stdout });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

/** Run a command with the terminal attached and resolve with its exit code. */
function attached(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { cwd: ROOT, env, stdio: 'inherit', shell: false });
    c.on('error', reject);
    c.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
  });
}

/** The dev Electron on this checkout, as `npm run app` starts it; the UI is built first when it is missing. */
async function launchElectron(env: NodeJS.ProcessEnv): Promise<number> {
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) {
    const vite = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
    const code = await attached(process.execPath, [vite, 'build', 'ui', '--outDir', '../dist/ui', '--emptyOutDir'], env);
    if (code !== 0) return code;
  }
  const electron = createRequire(import.meta.url)('electron') as string;
  return attached(electron, [ROOT], env);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // The seed's bd and git calls inherit this process's env: nothing of the real tracker or a session may reach them.
  for (const k of Object.keys(process.env)) if (stripped(k)) delete process.env[k];
  const out = (line: string) => process.stdout.write(`${line}\n`);
  try {
    const code = await runDemo({
      root: ROOT,
      env: process.env,
      launch: launchElectron,
      ask: (q) => askReset(q, { isTTY: process.stdin.isTTY === true, input: process.stdin, out }),
      out,
    });
    process.exit(code);
  } catch (e) {
    process.stderr.write(`app:demo: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
