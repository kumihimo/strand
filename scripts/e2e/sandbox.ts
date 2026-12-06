/**
 * What the end-to-end checks share: a sandbox (HOME, XDG folders, strand config, Electron profile and a demo
 * workspace in one temp folder) so a check never touches the real config and runs beside an installed Strand; a
 * stand-in for claude; and the desktop app launched through Playwright's Electron launcher. The app keeps the
 * cockpit key in memory (ADR 0036), so a check calls the API from inside the window, where the cookie is.
 */
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron, type ElectronApplication, type Page } from 'playwright-core';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const VERSION = (JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;

export function fail(msg: string): never {
  throw new Error(msg);
}

export async function until<T>(what: string, ms: number, probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) fail(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

export function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, cwd = ROOT): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('error', reject);
    c.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}:\n${out}`))));
  });
}

export type Sandbox = {
  box: string;
  home: string;
  ws: string;
  configDir: string;
  /** The Electron profile folder (STRAND_ELECTRON_PROFILE), so the app has its own single-instance lock. */
  profile: string;
  /** The stand-in claude writes its pid, folder and arguments here, one per line. */
  marker: string;
  env: NodeJS.ProcessEnv;
};

/** A fresh sandbox under the OS temp folder (POSIX: the stand-in claude is a shell script); `extra` joins its env. */
export function sandbox(extra: NodeJS.ProcessEnv = {}): Sandbox {
  const box = mkdtempSync(path.join(tmpdir(), 'strand-e2e-'));
  const home = path.join(box, 'home');
  const ws = path.join(box, 'ws');
  const configDir = path.join(ws, '.config');
  const profile = path.join(box, 'profile');
  const marker = path.join(box, 'claude.txt');
  const fakeClaude = path.join(box, 'claude');
  for (const d of [home, path.join(home, '.config'), path.join(home, '.local', 'share'), path.join(home, '.cache')]) mkdirSync(d, { recursive: true });
  // The cockpit asks for the version first; only a session records itself.
  writeFileSync(
    fakeClaude,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo '2.0.0 (Claude Code)'; exit 0; fi\n{ echo "$$"; pwd; printf '%s\\n' "$@"; } > '${marker}'\nexec sleep 3600\n`,
  );
  chmodSync(fakeClaude, 0o755);
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith('BEADS_') || k.startsWith('STRAND_') || k.startsWith('ELECTRON_') || k.startsWith('CLAUDE')) delete base[k];
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    E2E_TEST_APP_DATA_DIR: path.join(box, 'gitbutler'),
    GIT_AUTHOR_NAME: 'Strand E2E',
    GIT_AUTHOR_EMAIL: 'e2e@strand.invalid',
    GIT_COMMITTER_NAME: 'Strand E2E',
    GIT_COMMITTER_EMAIL: 'e2e@strand.invalid',
    BD_NON_INTERACTIVE: '1',
    STRAND_WORKSPACE: ws,
    STRAND_CONFIG_DIR: configDir,
    STRAND_CLAUDE_PATH: fakeClaude,
    STRAND_ELECTRON_PROFILE: profile,
    STRAND_NO_UPDATE: '1',
    ...extra,
  };
  return { box, home, ws, configDir, profile, marker, env };
}

/** Seed the demo workspace and return the id of its bead in Build, which a session can start on. */
export async function seedBuildBead(s: Sandbox): Promise<string> {
  const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
  return /\bbuild=(\S+)/.exec(seeded)?.[1] ?? fail(`no build bead in the seed output:\n${seeded}`);
}

export type Launched = { app: ElectronApplication; page: Page; origin: string; port: number };

/** Launch the app and wait for its window to show the cockpit and the API to answer. */
export async function launchApp(executablePath: string, env: NodeJS.ProcessEnv): Promise<Launched> {
  const app = await _electron.launch({ executablePath, env: env as Record<string, string>, timeout: 60_000 });
  const page = await app.firstWindow();
  const origin = await until('the window to load the cockpit', 60_000, () => {
    const u = page.url();
    return /^http:\/\/127\.0\.0\.1:\d+\//.test(u) ? new URL(u).origin : undefined;
  });
  await until('the cockpit API', 30_000, async () => ((await api(page, '/api/health')).status === 200 ? true : undefined));
  return { app, page, origin, port: Number(new URL(origin).port) };
}

/** Call the cockpit API from inside the window, with the window's own cookie and Origin. */
export async function api(page: Page, apiPath: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; text: string }> {
  return page.evaluate(
    async ({ apiPath, method, body }) => {
      const headers: Record<string, string> = body === undefined ? {} : { 'content-type': 'application/json' };
      const r = await fetch(apiPath, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, text: await r.text() };
    },
    { apiPath, method: init.method ?? 'GET', body: init.body },
  );
}

/**
 * Quit the app as the user does (its quit closes the cockpit server first) and wait for its process to exit.
 * Playwright's own close can hang once the app has quit itself, so the process is the signal.
 */
export async function quitApp(app: ElectronApplication, ms = 30_000): Promise<void> {
  const proc = app.process();
  const exited = () => proc.exitCode !== null || proc.signalCode !== null;
  await app.evaluate(({ app: a }) => void setImmediate(() => a.quit())).catch(() => undefined);
  await until('the app to exit', ms, () => (exited() ? true : undefined));
}

