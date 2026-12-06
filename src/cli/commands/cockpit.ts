import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import type { Ctx } from '../ctx.ts';
import { COCKPIT_WINDOWS, homeDir, type CockpitWindow } from '../../core/config.ts';
import type { BdRun } from '../../core/tracker.ts';
import { newToken } from '../../cockpit/auth.ts';
import { startAppServer } from '../../cockpit/app-server.ts';
import { cockpitPort, instanceFile, probeInstance, readInstance, removeInstance, writeInstance } from '../../cockpit/instance.ts';
import { REPO_ROOT } from '../../cockpit/server.ts';
import { assertCockpitUrl, findDesktopApp, launchDesktop, type DesktopApp, type SpawnDesktop } from '../../cockpit/desktop.ts';

export type Opener = (url: string) => Promise<unknown> | unknown;

/** How the cockpit window is opened; tests inject all three so no app or browser starts. */
export type WindowDeps = {
  /** Opens a normal tab in the default browser. */
  opener?: Opener;
  /** Finds the Strand desktop app; defaults to the packaged app, then the dev Electron. */
  findApp?: () => DesktopApp | undefined;
  /** Starts the desktop app. */
  spawn?: SpawnDesktop;
};

export type CockpitOptions = WindowDeps & {
  ctx: Ctx;
  port: number;
  open: boolean;
  /** How to open when `open` is true; defaults to `cockpit.window` from the config. */
  window?: CockpitWindow;
  uiDir?: string;
  /** The folder whose `src/cli/strand.ts` the session host runs; defaults to this checkout. Tests pass a fake. */
  hostRoot?: string;
  /** Called by POST /api/quit. Without it the quit route closes the server itself. */
  onQuit?: () => void;
  /** Runs bd to create a fresh install's tracker; defaults to the bundled bd. Tests pass a fake. */
  bd?: BdRun;
};

export type Started = { url: string; port: number; key: string; close: () => Promise<void> };

const USAGE = 'usage: strand cockpit [--port <0-65535>] [--no-open] [--window app|tab|none]';

const defaultOpener: Opener = async (url) => (await import('open')).default(url, { wait: false });

const defaultFindApp = () => findDesktopApp({ appRoot: REPO_ROOT, platform: process.platform, exists: existsSync });

/**
 * Print the cockpit link and open it as configured. `app` launches the Strand desktop app, which gets the key
 * from the key file itself, so the printed link carries no key. With no app found, and in `tab` and `none`
 * modes, the link carries the key (the risk ADR 0016 accepted, kept for these modes by ADR 0022).
 * A failure to open only prints a hint.
 */
async function showCockpit(label: string, port: number, key: string, ctx: Ctx, mode: CockpitWindow, deps: WindowDeps): Promise<void> {
  if (mode === 'app') {
    const app = (deps.findApp ?? defaultFindApp)();
    if (app) {
      ctx.out(`${label}: ${bareLink(port)}`);
      const warn = () => ctx.err('Could not start the Strand app. Run strand cockpit --window tab to open the cockpit in a browser.');
      try {
        launchDesktop(app, { appRoot: REPO_ROOT, env: ctx.env, spawn: deps.spawn, onError: warn });
      } catch {
        warn();
      }
      return;
    }
  }
  const url = linkOf(port, key);
  ctx.out(`${label}: ${url}`);
  if (mode === 'none') return;
  const warn = () => ctx.err('Could not open a browser. Open the URL above yourself.');
  const watched = new WeakSet<object>();
  const watch = (child: unknown) => {
    // A missing opener (no xdg-open) surfaces as an async 'error' on the child, not a rejection.
    if (child && typeof (child as { on?: unknown }).on === 'function' && !watched.has(child)) {
      watched.add(child);
      (child as NodeJS.EventEmitter).on('error', warn);
    }
  };
  try {
    assertCockpitUrl(url);
    const result = (deps.opener ?? defaultOpener)(url);
    watch(result);
    watch(await result);
  } catch {
    warn();
  }
}

/**
 * Start the server on 127.0.0.1 (the app's server, {@link startAppServer}) and return the launch URL, its port and
 * key, plus a close function. Terminals run in the session host, which outlives this server: `close` ends no session.
 */
export async function startCockpit(o: CockpitOptions): Promise<Started> {
  const token = newToken();
  let close: () => Promise<void> = async () => {};
  const onQuit = o.onQuit ?? (() => void close());
  const server = await startAppServer({ ctx: o.ctx, token, port: o.port, uiDir: o.uiDir, hostRoot: o.hostRoot, onQuit, bd: o.bd });
  close = server.close;
  if (o.open) await showCockpit('Cockpit', server.port, token, o.ctx, o.window ?? o.ctx.config.cockpit.window, o);
  return { url: linkOf(server.port, token), port: server.port, key: token, close };
}

function bareLink(port: number): string {
  return `http://127.0.0.1:${port}/`;
}

function linkOf(port: number, key: string): string {
  return `${bareLink(port)}?key=${key}`;
}

export type MainOptions = WindowDeps & {
  signal?: AbortSignal;
  /** Starts the server; tests inject one to prove a second run starts nothing. */
  start?: (o: CockpitOptions) => Promise<Started>;
};

/** Signals that stop the server cleanly. On Windows a closed console is SIGHUP and Ctrl+Break is SIGBREAK. */
const STOP_SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP', ...(process.platform === 'win32' ? (['SIGBREAK'] as const) : [])];

export async function main(args: string[], ctx: Ctx, opts: MainOptions = {}): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { port: { type: 'string' }, 'no-open': { type: 'boolean' }, window: { type: 'string' } },
  });
  const portRaw = values.port ?? cockpitPort(ctx.env);
  const port = /^\d+$/.test(portRaw) ? Number(portRaw) : NaN;
  if (!(port >= 0 && port <= 65535)) throw new Error(USAGE);
  if (values.window !== undefined && !(COCKPIT_WINDOWS as readonly string[]).includes(values.window)) throw new Error(USAGE);
  const mode: CockpitWindow =
    values['no-open'] || ctx.env.STRAND_COCKPIT_NO_OPEN === '1'
      ? 'none'
      : ((values.window as CockpitWindow | undefined) ?? ctx.config.cockpit.window);

  const platform = process.platform;
  const home = homeDir(ctx.env, platform);
  const file = instanceFile(ctx.env, platform, home);

  // One server per user: a live one found through the key file gets a window, nothing else.
  const attach = async (): Promise<boolean> => {
    const found = readInstance(file);
    if (!found || !(await probeInstance(found))) return false;
    await showCockpit('Cockpit already running', found.port, found.key, ctx, mode, opts);
    return true;
  };
  if (await attach()) return 0;

  let wake = () => {};
  let stopping = false;
  const requestStop = () => {
    stopping = true;
    wake();
  };
  let started: Started;
  try {
    started = await (opts.start ?? startCockpit)({ ctx, port, open: false, onQuit: requestStop });
  } catch (e) {
    // A busy port: a slow probe, or two starts racing before the file was written. Look once more.
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE' && (await attach())) return 0;
    throw e;
  }
  const pid = process.pid;
  const removeFile = () => removeInstance(file, pid);
  // An uncaught error still emits 'exit': the file must not outlive the server.
  process.on('exit', removeFile);
  const signal = opts.signal;
  try {
    // A stale or forged file is simply overwritten.
    writeInstance(file, { port: started.port, pid, key: started.key });
    await showCockpit('Cockpit', started.port, started.key, ctx, mode, opts);
    await new Promise<void>((resolve) => {
      wake = resolve;
      if (stopping || signal?.aborted) return resolve();
      for (const s of STOP_SIGNALS) process.once(s, requestStop);
      signal?.addEventListener('abort', requestStop);
    });
  } finally {
    for (const s of STOP_SIGNALS) process.off(s, requestStop);
    signal?.removeEventListener('abort', requestStop);
    removeFile();
    process.off('exit', removeFile);
    await started.close();
  }
  return 0;
}
