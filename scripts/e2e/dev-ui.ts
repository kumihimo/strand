/**
 * End-to-end check: `npm run dev:ui` against the desktop app (ADR 0036, RFC 0005 section 12).
 *
 *   node scripts/e2e/dev-ui.ts
 *
 * Seeds the demo workspace in a sandbox, starts the Vite dev server (`vite ui`, as npm run dev:ui does) with
 * STRAND_COCKPIT_PORT, then launches the app from this checkout through Playwright's Electron launcher with the same
 * port and STRAND_UI_DEV_URL. It passes when the window loads the page from Vite, the board shows the demo beads
 * through Vite's proxy, and the server's own checks are unchanged: no key is 401, a foreign Host or Origin is 403,
 * Vite's origin is not let in without the proxy's rewrite. Last, it quits the app and stops Vite, and checks that
 * neither port still listens. Runs on Linux, macOS and Windows; needs a display, bd on PATH and git. No built UI is
 * needed. The sandbox is removed on a pass and kept for inspection on a failure.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import { createRequire } from 'node:module';
import path from 'node:path';
import { COOKIE_NAME, HEADER_NAME } from '../../src/cockpit/auth.ts';
import { ROOT, api, fail, launchApp, quitApp, run, sandbox, stopHost, until, type Launched } from './sandbox.ts';

/** A port free on 127.0.0.1 right now. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const a = s.address();
      s.close(() => (typeof a === 'object' && a ? resolve(a.port) : reject(new Error('no port'))));
    });
  });
}

/** True when something accepts a connection on 127.0.0.1:port. */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const c = connect({ host: '127.0.0.1', port });
    c.once('connect', () => {
      c.destroy();
      resolve(true);
    });
    c.once('error', () => resolve(false));
  });
}

/** The status of a GET; node:http, since fetch() refuses to set Host. */
function status(port: number, p: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port, path: p, headers, agent: false }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    r.on('error', reject);
    r.end();
  });
}

function expect(what: string, got: unknown, want: unknown): void {
  if (got !== want) fail(`${what}: got ${String(got)}, expected ${String(want)}`);
  console.log(`ok: ${what} (${String(got)})`);
}

/** End a process and its children: Vite's esbuild service runs as a child. */
async function stopTree(c: ChildProcess): Promise<void> {
  if (c.exitCode !== null || c.signalCode !== null || c.pid === undefined) return;
  const gone = new Promise<void>((resolve) => c.once('exit', () => resolve()));
  if (process.platform === 'win32') await run('taskkill', ['/PID', String(c.pid), '/T', '/F'], process.env).catch(() => undefined);
  else c.kill('SIGTERM');
  await Promise.race([gone, new Promise((r) => setTimeout(r, 10_000))]);
  if (c.exitCode === null && c.signalCode === null) c.kill('SIGKILL');
}

async function main(): Promise<void> {
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const viteBin = path.join(ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  // Windows keeps per-user data under these: they go into the sandbox too. USERPROFILE stays: with it moved,
  // Playwright's Electron launch never connects.
  const s = sandbox();
  const win = process.platform === 'win32' ? { APPDATA: path.join(s.home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(s.home, 'AppData', 'Local') } : {};
  Object.assign(s.env, win);
  const cockpitPort = await freePort();
  const vitePort = await freePort();
  const devUrl = `http://127.0.0.1:${vitePort}`;
  let vite: ChildProcess | undefined;
  let viteLog = '';
  let launched: Launched | undefined;
  let ok = false;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    if (!/^Beads: /m.test(seeded)) fail(`no beads in the seed output:\n${seeded}`);
    console.log(`seeded ${s.ws}`);

    vite = spawn(process.execPath, [viteBin, 'ui', '--port', String(vitePort), '--strictPort'], {
      cwd: ROOT,
      env: { ...s.env, STRAND_COCKPIT_PORT: String(cockpitPort) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    vite.stdout!.on('data', (d) => (viteLog += d));
    vite.stderr!.on('data', (d) => (viteLog += d));
    await until('the Vite dev server', 60_000, async () => ((await status(vitePort, '/').catch(() => 0)) === 200 ? true : undefined));
    console.log(`Vite on ${devUrl}, proxying /api to 127.0.0.1:${cockpitPort}`);

    // No trailing separator: on Windows a quoted "C:\repo\" would escape its closing quote.
    const appDir = ROOT.replace(/[\\/]+$/, '');
    launched = await launchApp(electron, { ...s.env, STRAND_COCKPIT_PORT: String(cockpitPort), STRAND_UI_DEV_URL: devUrl }, [appDir]);
    const { app, page } = launched;
    expect('the window loads the page from Vite', launched.origin, devUrl);
    expect('the page is served by Vite (its client script)', await page.evaluate(() => [...document.scripts].some((x) => x.src.includes('/@vite/client'))), true);
    expect('the app server listens on STRAND_COCKPIT_PORT', await listening(cockpitPort), true);

    // The demo beads, through Vite's proxy, with the cookie the app set on Vite's origin.
    const board = await api(page, '/api/board');
    expect('GET /api/board through the proxy', board.status, 200);
    // The board hides closed beads by default ("Hide closed").
    const cards = (JSON.parse(board.text) as { cards: { id: string; title: string; status: string }[] }).cards.filter((c) => c.status !== 'closed');
    if (cards.length === 0) fail('the board has no open cards');
    // First-run setup shows while a tool is missing (gh, or the stand-in claude's old version): skip it as a user would.
    const skip = page.getByRole('button', { name: 'Skip for now', exact: true });
    if (await skip.isVisible().catch(() => false)) await skip.click();
    await page.evaluate(() => void (location.hash = '#/board'));
    for (const c of cards) await page.getByText(c.title, { exact: true }).first().waitFor({ timeout: 30_000 });
    console.log(`ok: the board shows all ${cards.length} open demo beads: ${cards.map((c) => `${c.id} "${c.title}"`).join(', ')}`);

    // A press on the bead's id copies it, from Vite's origin too.
    const first = cards[0]!.id;
    await page.evaluate((id) => void (location.hash = `#/board?bead=${id}`), first);
    await page.locator('.panelbar').getByRole('button', { name: `Copy ${first}`, exact: true }).click({ timeout: 20_000 });
    await until('the id on the clipboard', 5_000, async () => ((await app.evaluate(({ clipboard }) => clipboard.readText())) === first ? true : undefined));
    console.log(`ok: a press on the id copies ${first}`);

    // The server's checks are unchanged. The key is read from the window's cookie, on Vite's origin.
    const cookies = (await app.evaluate(({ session }, url) => session.fromPartition('strand').cookies.get({ url }), `${devUrl}/`)) as { name: string; value: string; httpOnly: boolean }[];
    const keyCookie = cookies.find((c) => c.name === COOKIE_NAME) ?? fail(`no ${COOKIE_NAME} cookie on ${devUrl}`);
    expect('the key cookie on Vite\'s origin is HttpOnly', keyCookie.httpOnly, true);
    const key = keyCookie.value;
    const direct = `127.0.0.1:${cockpitPort}`;
    expect('direct, no key', await status(cockpitPort, '/api/health'), 401);
    expect('direct, the key', await status(cockpitPort, '/api/health', { [HEADER_NAME]: key }), 200);
    expect('direct, the key, a foreign Host', await status(cockpitPort, '/api/health', { [HEADER_NAME]: key, host: 'evil.example' }), 403);
    expect('direct, the key, Vite\'s Origin (only the proxy rewrites it)', await status(cockpitPort, '/api/health', { [HEADER_NAME]: key, host: direct, origin: devUrl }), 403);
    expect('direct, ?key= is no way in', await status(cockpitPort, `/?key=${key}`), 401);
    expect('through Vite, no key', await status(vitePort, '/api/health'), 401);
    expect('through Vite, the cookie', await status(vitePort, '/api/health', { cookie: `${COOKIE_NAME}=${key}`, origin: devUrl }), 200);

    await quitApp(app);
    launched = undefined;
    expect('after quit the app server port is free', await listening(cockpitPort), false);
    await stopTree(vite);
    expect('after stop the Vite port is free', await listening(vitePort), false);
    ok = true;
  } catch (e) {
    await launched?.page.screenshot({ path: path.join(s.box, 'failure.png') }).catch(() => undefined);
    if (viteLog) console.error(`Vite said:\n${viteLog}`);
    throw e;
  } finally {
    if (launched) await quitApp(launched.app).catch(() => launched?.app.process().kill('SIGKILL'));
    if (vite) await stopTree(vite);
    await stopHost(s);
    if (ok) rmSync(s.box, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else console.error(`sandbox kept for inspection: ${s.box}`);
  }
  console.log('PASS: npm run dev:ui shows the board from Vite against the app\'s server, with its checks unchanged');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
