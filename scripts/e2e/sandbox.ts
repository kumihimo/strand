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
import { findHost } from '../../src/host/launch.ts';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostDir, hostFile } from '../../src/host/paths.ts';
import { END_ANSWER_MS } from '../../src/host/client.ts';

export const ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const VERSION = (JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;

export function fail(msg: string): never {
  throw new Error(msg);
}

/** The page reads `url` slowly for the next `ms`, as on a busy PC: what it asks meanwhile is answered at their end. */
export async function slowReads(page: Page, url: string, ms: number): Promise<void> {
  const end = Date.now() + ms;
  await page.route(url, async (r) => {
    if (r.request().method() === 'GET') await new Promise((done) => setTimeout(done, Math.max(0, end - Date.now())));
    await r.continue().catch(() => {});
  });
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
    BD_DISABLE_METRICS: '1',
    DOLT_ROOT_PATH: home,
    STRAND_WORKSPACE: ws,
    STRAND_CONFIG_DIR: configDir,
    STRAND_CLAUDE_PATH: fakeClaude,
    STRAND_ELECTRON_PROFILE: profile,
    STRAND_NO_UPDATE: '1',
    // No session bus: no check shows a notification or a tray icon on the desktop it runs on, and a close still quits.
    DBUS_SESSION_BUS_ADDRESS: 'disabled:',
    ...extra,
  };
  return { box, home, ws, configDir, profile, marker, env };
}

/** A claude that prints 200 lines, then one line for each key it reads and each new size. Its pid goes to the marker. */
export function standIn(s: Sandbox): void {
  const script = path.join(s.box, 'stand-in.mjs');
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('2.0.0 (Claude Code)'); process.exit(0); }
writeFileSync(${JSON.stringify(s.marker)}, String(process.pid));
for (let i = 1; i <= 200; i++) console.log('LINE-' + i);
process.stdin.setRawMode(true);
process.stdin.on('data', (d) => console.log('KEY-' + d.toString('hex')));
process.stdout.on('resize', () => console.log('SIZE-' + process.stdout.columns + 'x' + process.stdout.rows));
`,
  );
  writeFileSync(path.join(s.box, 'claude'), `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
  chmodSync(path.join(s.box, 'claude'), 0o755);
}

/** Seed the demo workspace and return the id of its bead in Build, which a session can start on. */
export async function seedBuildBead(s: Sandbox): Promise<string> {
  const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
  return /\bbuild=(\S+)/.exec(seeded)?.[1] ?? fail(`no build bead in the seed output:\n${seeded}`);
}

export type Launched = { app: ElectronApplication; page: Page; origin: string; port: number };

/**
 * Launch the app and wait for its window to show the cockpit and the API to answer. `args` go to the executable:
 * the checkout's Electron takes the repo folder as its app.
 */
export async function launchApp(executablePath: string, env: NodeJS.ProcessEnv, args: string[] = []): Promise<Launched> {
  const app = await _electron.launch({ executablePath, args, env: env as Record<string, string>, timeout: 60_000 });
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
 * How the app fits its window: nothing in the list when it fills it exactly and the document does not scroll, by a
 * script or a focus either. Every layout check uses this one. What is placed against the document and not its pane is
 * named even while it is in view, since a longer text would push it out and lengthen the document.
 */
export function windowFit(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const out: string[] = [];
    const [html, body] = [document.documentElement, document.body];
    if (html.clientWidth !== innerWidth || html.clientHeight !== innerHeight) out.push(`the window shows a scroll bar of its own: ${html.clientWidth}x${html.clientHeight} of ${innerWidth}x${innerHeight}`);
    for (const el of [html, body]) {
      const name = el === html ? 'the document' : 'the body';
      if (el.scrollHeight > innerHeight || el.scrollWidth > innerWidth) out.push(`${name} is ${el.scrollWidth}x${el.scrollHeight} in a window of ${innerWidth}x${innerHeight}`);
      const was = [el.scrollLeft, el.scrollTop] as const;
      el.scrollTo({ left: 1e6, top: 1e6, behavior: 'instant' });
      if (el.scrollLeft || el.scrollTop) out.push(`${name} can be scrolled by ${el.scrollLeft}, ${el.scrollTop}`);
      el.scrollTo({ left: was[0], top: was[1], behavior: 'instant' });
      if (was[0] || was[1]) out.push(`${name} is scrolled by ${was.join(', ')}`);
    }
    const ends = (what: string, el: Element | null | undefined, bottom: number) => {
      const at = el?.getBoundingClientRect().bottom;
      if (at === undefined) out.push(`no ${what}`);
      else if (Math.abs(at - bottom) >= 1) out.push(`${what} ends at ${at}, not ${bottom}`);
    };
    for (const sel of ['#root', '[data-slot="sidebar-wrapper"]', '.appbody', '.approw']) ends(sel, document.querySelector(sel), innerHeight);
    // The sidebar, unless the window is narrow: there it is a sheet.
    for (const sel of ['[data-slot="sidebar-container"]', '[data-slot="sidebar-inner"]']) {
      const bar = document.querySelector(`.appbody ${sel}`);
      if (bar?.checkVisibility()) ends(sel, bar, innerHeight);
    }
    // Beside a chat both reach the bottom; over it the page and the drawer end where the next one starts.
    const [row, col] = [document.querySelector('.approw'), document.querySelector('.pagecol')];
    const [main, drawer] = [document.querySelector('.pagecol > main'), document.querySelector('.pagecol > .detail')];
    const stacked = row && getComputedStyle(row).flexDirection === 'column';
    const next = (el: Element | null | undefined, end: number) => el?.nextElementSibling?.getBoundingClientRect().top ?? end;
    const bottom = stacked ? next(col, innerHeight) : innerHeight;
    ends('.pagecol', col, bottom);
    ends('main', main, next(main, bottom));
    if (drawer) {
      ends('.detail', drawer, bottom);
      ends('the last part of .detail', drawer.lastElementChild, bottom);
    }
    if (document.querySelector('.chatpane')) ends('.chatpane', document.querySelector('.chatpane'), innerHeight);
    const [first, last] = [document.querySelector('.appbar')?.getBoundingClientRect(), row?.getBoundingClientRect()];
    if (first?.top !== 0 || first.left !== 0 || Math.abs(first.right - innerWidth) >= 1 || !last || Math.abs(last.right - innerWidth) >= 1) out.push('the app does not reach the top or a side of the window');
    const loose = [...document.querySelectorAll<HTMLElement>('.approw *')].filter((el) => el.offsetParent === body && getComputedStyle(el).position === 'absolute');
    if (loose.length) out.push(`placed against the document: ${[...new Set(loose.map((el) => `"${el.textContent!.trim().slice(0, 20)}" in ${['dbody', 'session', 'detail', 'board'].find((c) => el.closest(`.${c}`)) ?? 'the page'}`))].join(', ')}`);
    return out;
  });
}

/** The words of a question the app asks (ui/src/lib/question.ts), as the script reads them. */
export const wordsOf = (q: { title: string; text: string }) => `${q.title} ${q.text}`;

/**
 * Answer each question the page asks before something is lost or ended (Ask.tsx), as `yes` says at the time. `seen`
 * gets its words once it is gone and the focus is back. It answers them all, so a script that uses it presses none itself.
 */
export function answerQuestions(page: Page, yes: () => boolean, seen: (words: string) => void = () => {}): void {
  const question = page.locator('[data-ask][data-state="open"]');
  void (async () => {
    while (!page.isClosed()) {
      try {
        await question.waitFor({ timeout: 0 });
        const words = await question.evaluate((el, slot) => {
          el.querySelector<HTMLElement>(`[data-slot="alert-dialog-${slot}"]`)!.click();
          return ['title', 'description'].map((part) => el.querySelector(`[data-slot="alert-dialog-${part}"]`)!.textContent).join(' ');
        }, yes() ? 'action' : 'cancel');
        await page.locator('[data-ask]').waitFor({ state: 'detached', timeout: 5_000 });
        seen(words);
      } catch {
        await new Promise((r) => setTimeout(r, 100)); // The page reloaded or the app quit.
      }
    }
  })();
}

export async function expectWindowFit(page: Page, what: string): Promise<void> {
  const bad = await windowFit(page);
  if (bad.length) fail(`${what}: ${bad.join('; ')}`);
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


/** At most 10 s for a cleanup step, so a stuck one never hangs the check. */
export function withTimeout<T>(p: Promise<T>, ms = 10_000): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timed out')), ms).unref())]);
}

/**
 * End the sandbox's session host and its sessions, then wait for the process to exit, so nothing still writes into
 * the sandbox when it is removed. The packaged app keeps its host in the config folder and the checkout's app (run
 * with STRAND_DEV=1) in its dev folder (hostDir), so both are tried. `knownPid` is used when host.json is gone.
 */
export async function stopHost(s: Sandbox, knownPid?: number): Promise<void> {
  const pids = new Set<number>(knownPid ? [knownPid] : []);
  for (const env of [{ ...s.env, STRAND_DEV: undefined }, { ...s.env, STRAND_DEV: '1' }]) {
    const host = readHostFile(hostFile(hostDir(s.configDir, env, 'linux')));
    if (!host) continue;
    pids.add(host.pid);
    const c = await withTimeout(findHost(s.configDir, env, 'linux')).catch(() => undefined);
    // End host answers once the sessions have ended, which can take longer than a request's default 10 s.
    await (c ? withTimeout(c.request('end', {}, END_ANSWER_MS), END_ANSWER_MS + 1000) : undefined)?.catch(() => undefined);
    c?.close();
  }
  for (const pid of pids) {
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    if (alive()) process.kill(pid, 'SIGTERM');
    await until('the sandbox host to exit', 15_000, () => (alive() ? undefined : true)).catch(() => process.kill(pid, 'SIGKILL'));
  }
}
