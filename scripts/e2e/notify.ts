/**
 * End-to-end check (Linux): the desktop notifications, the tray and their switches.
 *
 *   npm run test:notify          (builds the UI first)
 *   node scripts/e2e/notify.ts [release/linux-unpacked/strand]   (with dist/ui already built; or a packaged app)
 *
 * Launches the app, from this checkout by default, in a sandbox with the demo workspace seeded, on a session bus of its own with a
 * stand-in desktop (desktop.py) that takes the notifications and the tray icon and presses them: nothing shows on the
 * desktop of this PC. A stand-in Gitea on this PC says how CI is, and the stand-in for claude fails. It looks every 30 s,
 * as the app does, so it takes about five minutes. Set STRAND_E2E_SHOTS to a folder to keep screenshots of Settings.
 * Needs a display, bd on PATH, git, dbus-daemon, dbus-send, and python3 with dbus and gi. The sandbox is removed on a pass
 * and kept on a failure.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright-core';
import { ROOT, api, expectWindowFit, fail, launchApp, quitApp, run, sandbox, stopHost, until, type Launched } from './sandbox.ts';

/** A look of the app, with room. */
const LOOK_MS = 45_000;

const forge = { sha: 'a'.repeat(40), state: 'pending', writes: [] as string[] };
const gitea = createServer((req, res) => {
  const url = req.url ?? '';
  if (req.method !== 'GET') forge.writes.push(`${req.method} ${url}`);
  const json = (): unknown => {
    if (url.startsWith('/api/v1/user')) return { login: 'demo' };
    if (url.includes('/actions/runs')) return { workflow_runs: [{ id: 1, workflow_id: 'ci.yml', path: 'ci.yml', status: forge.state === 'pending' ? 'in_progress' : 'completed', conclusion: forge.state }] };
    if (url.includes('/status')) return { statuses: [{ context: 'SECRET check', status: forge.state }] };
    if (url.includes('/reviews') || url.includes('/comments')) return [];
    if (url.includes('/pulls?')) return [{ number: 12, state: 'open', merged: false, html_url: '', updated_at: forge.sha, user: { login: 'demo' }, head: { ref: 'demo/export-format-docs', sha: forge.sha, repo: { full_name: 'demo/orders-service' } } }];
    return undefined;
  };
  const body = json();
  res.writeHead(body === undefined ? 404 : 200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body ?? {}));
});

type Said = { notification?: number; title?: string; body?: string; icon?: true; menu?: string[]; closed?: number; ready?: true; panel?: boolean; watcher?: boolean; error?: string };

/** The stand-in desktop on a bus of its own. */
async function desktop(box: string) {
  // A config of its own: the usual one starts the services of this PC's desktop on it.
  const config = path.join(box, 'bus.conf');
  writeFileSync(config, `<busconfig><type>session</type><listen>unix:path=${path.join(box, 'bus')}</listen><policy context="default"><allow send_destination="*" eavesdrop="true"/><allow eavesdrop="true"/><allow own="*"/></policy></busconfig>\n`);
  const daemon = spawn('dbus-daemon', [`--config-file=${config}`, '--nofork', '--print-address'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const address = await new Promise<string>((ok, no) => {
    daemon.stdout!.once('data', (d: Buffer) => ok(d.toString().trim()));
    daemon.once('error', no);
  });
  const py = spawn('python3', [path.join(ROOT, 'scripts', 'e2e', 'desktop.py')], { env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: address }, stdio: ['pipe', 'pipe', 'inherit'] });
  const said: Said[] = [];
  let rest = '';
  py.stdout!.on('data', (d: Buffer) => {
    const lines = (rest + d.toString()).split('\n');
    rest = lines.pop()!;
    for (const l of lines) said.push(JSON.parse(l) as Said);
  });
  await until('the stand-in desktop', 10_000, () => (said.length ? true : undefined));
  return {
    address,
    said,
    shown: () => said.filter((s) => s.notification !== undefined),
    act: (l: string) => void py.stdin!.write(`${l}\n`),
    end: () => [py, daemon].forEach((c: ChildProcess) => c.kill()),
  };
}

const ok = (what: string) => console.log(`ok: ${what}`);
const window = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
const close = (app: ElectronApplication) => app.evaluate(({ BrowserWindow }) => void setImmediate(() => BrowserWindow.getAllWindows()[0]!.close()));
const visible = (app: ElectronApplication, yes: boolean) => until(yes ? 'the window to show' : 'the window to hide', 10_000, async () => ((await window(app))[0] === yes ? true : undefined));
const over = (p: ChildProcess) => p.exitCode !== null || p.signalCode !== null;
const ended = (p: ChildProcess) => until('the app to end', 30_000, () => (over(p) ? true : undefined));

async function shots(page: Page): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  const was = await page.evaluate(() => document.documentElement.className);
  for (const theme of ['light', 'dark', 'dark contrast', 'light contrast'])
    for (const width of [1280, 640]) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate((c) => void (document.documentElement.className = c), theme);
      await page.waitForTimeout(250);
      await page.screenshot({ path: path.join(dir, `settings-${theme.replace(' ', '-')}-${width}.png`) });
    }
  await page.evaluate((c) => void (document.documentElement.className = c), was);
  await page.emulateMedia({ forcedColors: 'active' });
  await page.waitForTimeout(400);
  await page.screenshot({ path: path.join(dir, 'settings-forced-640.png') });
  await page.emulateMedia({ forcedColors: 'none' });
  await page.setViewportSize({ width: 1280, height: 800 });
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:notify does)');
  const packaged = process.argv[2];
  await new Promise<void>((r) => gitea.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(gitea.address() as AddressInfo).port}`;
  const s = sandbox({ STRAND_GITEA_URL: base, STRAND_GITEA_TOKEN: 'stand-in' });
  writeFileSync(path.join(s.box, 'claude'), "#!/bin/sh\nif [ \"$1\" = --version ]; then echo '2.0.0 (Claude Code)'; exit 0; fi\nsleep 1\nexit 3\n");
  chmodSync(path.join(s.box, 'claude'), 0o755);
  const [program, args] = packaged ? [path.resolve(packaged), []] : [createRequire(import.meta.url)('electron') as unknown as string, [ROOT]];
  const launch = () => launchApp(program, s.env, args);
  let passed = false;
  let launched: Launched | undefined;
  /** Playwright gives it only while the app runs. */
  let proc: ChildProcess | undefined;
  let d: Awaited<ReturnType<typeof desktop>> | undefined;
  try {
    d = await desktop(s.box);
    s.env.DBUS_SESSION_BUS_ADDRESS = d.address;
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const [specify, build, review, bug, decision, blocked] = [id('specify'), id('build'), id('review'), id('bug'), id('decision'), id('blocked')];
    await run('git', ['remote', 'add', 'origin', `${base}/demo/orders-service.git`], s.env, path.join(s.ws, 'orders-service'));
    const tracker = path.join(s.ws, 'tracker');
    const bd = (...args: string[]) => run('bd', args, { ...s.env, BEADS_DIR: path.join(tracker, '.beads') }, tracker);
    const memory = () => (existsSync(path.join(tracker, '.strand', 'notified')) ? readdirSync(path.join(tracker, '.strand', 'notified')) : []);

    launched = await launch();
    let { app, page } = launched;
    proc = app.process();
    await page.setViewportSize({ width: 1280, height: 800 });
    const next = async (what: string, n: number) => (await until(what, LOOK_MS, () => d!.shown()[n - 1])) as Required<Said>;

    // 1. What is there at the first look is no news. Then two specs wait, one of them in view.
    await until('the first look', LOOK_MS, () => (memory().includes('looked-notifyReview') ? true : undefined));
    if (d.shown().length) fail(`the first look told ${JSON.stringify(d.shown())}`);
    if (!d.said.some((x) => x.icon)) fail('there is no tray icon');
    // Xvfb has no window manager to give the focus.
    await app.evaluate(({ BrowserWindow }) => void (BrowserWindow.getAllWindows()[0]!.isFocused = () => true));
    await page.evaluate((b) => void (location.hash = `#/board?bead=${b}`), bug);
    const back = await api(page, `/api/beads/${specify}/request-changes`, { method: 'POST', body: { note: 'SECRET note' } });
    if (back.status !== 200) fail(`request changes answered ${back.status}: ${back.text}`);
    await bd('update', specify, '--title=Export <b>orders</b> as CSV', '--design=SECRET Given orders\nWhen I export\nThen a file is made');
    await bd('update', bug, '--status=in_progress', '--description=As a user, I want it fixed, so that SECRET works', '--acceptance=- [ ] It works (check: npm test)');
    const first = await next('the approval', 1);
    if (first.title !== 'Waits for your approval' || first.body !== `${specify} Export ‹b›orders‹/b› as CSV`) fail(`it said ${JSON.stringify(first)}`);
    if (!memory().some((f) => f.startsWith(`${bug}~approval~`))) fail('the bead in view was not seen');
    ok('a spec that waits is told, and not the one in view');

    // 2. The first close says that the app stays, once. A press on the icon brings the window back with its text.
    await app.evaluate(({ dialog }) => {
      const g = globalThis as unknown as { said: string[] };
      g.said = [];
      dialog.showMessageBox = (async (_w: unknown, o: { message: string }) => (g.said.push(o.message), { response: 0, checkboxChecked: false })) as never;
    });
    await page.getByRole('button', { name: 'New bead' }).first().click();
    const title = page.getByRole('dialog').getByLabel('Title');
    await title.fill('half typed');
    for (const back of ['the icon', 'a second start']) {
      await close(app);
      await visible(app, false);
      if (back === 'the icon') d.act('icon');
      // As Playwright starts the first one: an unpacked build has no sandbox helper owned by root.
      else await run(program, [...args, '--no-sandbox'], s.env);
      await visible(app, true);
    }
    const asked = await app.evaluate(() => (globalThis as unknown as { said: string[] }).said);
    if (asked.join() !== 'Strand stays in the tray') fail(`the closes said: ${asked.join()}`);
    if ((await title.inputValue()) !== 'half typed') fail('the typed text is gone');
    await title.fill('');
    await page.keyboard.press('Escape');
    ok('a close keeps the app in the tray and what was typed, and says so once');

    // 3. With the window closed a session and CI fail: one notification, or two.
    await close(app);
    await visible(app, false);
    forge.sha = 'b'.repeat(40);
    forge.state = 'failure';
    const started = await api(page, `/api/beads/${build}/session`, { method: 'POST', body: { mode: 'work' } });
    if (started.status !== 201) fail(`start answered ${started.status}: ${started.text}`);
    const failures: Required<Said>[] = [await next('the failures', 2)];
    // The two can fall on both sides of a look.
    if (failures[0]!.title !== '2 beads need you') failures.push(await next('the other failure', 3));
    const text = failures.map((f) => `${f.title}: ${f.body}`).join('\n');
    if (!text.includes(`CI failed: ${review} `) || !text.includes(`Session failed: ${build} `)) fail(`they said ${text}`);
    d.act(`press ${failures.at(-1)!.notification}`);
    await visible(app, true);
    ok(`a failed session and failed CI are told with the window closed${failures.length === 1 ? ', as one' : ''}`);

    // 4. Ready for review, with the window closed. A press opens that bead.
    await page.evaluate(() => void (location.hash = '#/epics'));
    await close(app);
    await visible(app, false);
    const n = d.shown().length + 1;
    forge.sha = 'c'.repeat(40);
    forge.state = 'success';
    // The forge is asked again each half minute at most, so this can take two looks.
    const ready = (await until('ready for review', 2 * LOOK_MS, () => d!.shown()[n - 1])) as Required<Said>;
    if (ready.title !== 'Ready for review' || !ready.body.startsWith(`${review} `)) fail(`it said ${JSON.stringify(ready)}`);
    d.act(`press ${ready.notification}`);
    await visible(app, true);
    await until('the bead to open', 10_000, () => (page.url().endsWith(`#/epics?bead=${review}`) ? true : undefined));
    await page.locator('section.detail').waitFor({ timeout: 20_000 });
    ok('ready for review is told, and a press opens the bead');

    // That bead is in the drawer of the focused window, but behind a dialog: what happens to it is told.
    await app.evaluate(({ BrowserWindow }) => void (BrowserWindow.getAllWindows()[0]!.isFocused = () => true));
    await page.getByRole('button', { name: 'New bead' }).first().click();
    await title.waitFor();
    forge.sha = 'd'.repeat(40);
    forge.state = 'failure';
    const behind = (await until('failed CI behind a dialog', 2 * LOOK_MS, () => d!.shown()[n])) as Required<Said>;
    if (behind.title !== 'CI failed' || !behind.body.startsWith(`${review} `)) fail(`it said ${JSON.stringify(behind)}`);
    await page.keyboard.press('Escape');
    ok('a bead behind a dialog is not in view');

    // 5. The switches.
    await page.evaluate(() => void (location.hash = '#/settings/notifications'));
    const config = () => JSON.parse(readFileSync(path.join(s.configDir, 'config.json'), 'utf8')) as Record<string, unknown>;
    const names = { notifyApproval: 'A spec waits for your approval', notifyFailed: 'A session, a review or CI fails', notifyReview: 'A bead is ready for review', tray: 'Stay in the tray when the window closes' };
    await page.getByRole('switch', { name: names.tray }).scrollIntoViewIfNeeded({ timeout: 20_000 });
    await expectWindowFit(page, 'Settings');
    await shots(page);
    for (const [key, name] of Object.entries(names)) {
      const sw = page.getByRole('switch', { name });
      for (const v of ['off', 'on']) {
        await sw.click();
        await until(`${key} to be saved ${v}`, 10_000, () => (config()[key] === v ? true : undefined));
        await until(`${key} to show ${v}`, 10_000, async () => ((await sw.getAttribute('aria-checked')) === String(v === 'on') ? true : undefined));
      }
    }
    ok('Settings has the four switches, each saved as it is pressed');

    // 6. A quit from the tray that would lose text shows the window and asks, and No keeps the app.
    await app.evaluate(({ dialog }) => void (dialog.showMessageBoxSync = (() => ((globalThis as unknown as { said: string[] }).said.push('quit?'), 1)) as never));
    await page.getByRole('button', { name: 'New bead' }).first().click();
    await title.fill('half typed');
    await close(app);
    await visible(app, false);
    d.act('menu Quit Strand');
    await visible(app, true);
    await until('the question', 5_000, async () => ((await app.evaluate(() => (globalThis as unknown as { said: string[] }).said.at(-1))) === 'quit?' ? true : undefined));
    if ((await title.inputValue()) !== 'half typed') fail('the typed text is gone after No');
    await title.fill('');
    await page.keyboard.press('Escape');
    // No holds the next close back for a moment.
    await page.waitForTimeout(1_000);
    ok('a quit from the tray asks before it loses text');

    // 7. Quit in the tray quits, with the window closed. After a restart nothing is told again.
    await close(app);
    await visible(app, false);
    d.act('menu Quit Strand');
    await ended(proc);
    if (!d.said.some((x) => x.menu?.join() === 'Open Strand,Quit Strand')) fail(`the menu was ${JSON.stringify(d.said.filter((x) => x.menu))}`);
    const before = d.shown().length;
    launched = await launch();
    ({ app, page } = launched);
    proc = app.process();
    await page.waitForTimeout(12_000);
    if (d.shown().length !== before) fail(`after a restart it told ${JSON.stringify(d.shown().at(-1))}`);
    ok('Quit in the tray ends the app, and a restart tells nothing again');

    // 8. The panel that showed the icon goes: a close ends the app, as before there was a tray.
    d.act('panel off');
    await until('the panel to go', 5_000, () => (d!.said.some((x) => x.panel === false) ? true : undefined));
    await close(app);
    await ended(proc);
    ok('without a tray a close ends the app');

    // 9. Two specs come to wait while the app is closed: one notification at its start, whose press opens the Board. The
    // desktop has no place for icons as the app starts. One that comes later gets the icon, and the window can close to it.
    // When it goes for good, the window comes back.
    const watcher = async (on: boolean) => {
      d!.act(`watcher ${on ? 'on' : 'off'}`);
      await until(`the watcher to be ${on ? 'there' : 'gone'}`, 5_000, () => (d!.said.findLast((x) => x.watcher !== undefined)?.watcher === on ? true : undefined));
    };
    d.act('panel on');
    await watcher(false);
    const icons = () => d!.said.filter((x) => x.icon).length;
    const had = icons();
    for (const b of [decision, blocked]) await bd('update', b, '--status=in_progress', '--description=As a user, I want this, so that it works', '--acceptance=- [ ] It works (check: npm test)');
    launched = await launch();
    ({ app, page } = launched);
    proc = app.process();
    const both = await next('the two specs', before + 1);
    if (both.title !== '2 beads need you' || ![decision, blocked].every((b) => both.body.includes(`Waits for your approval: ${b} `))) fail(`it said ${JSON.stringify(both)}`);
    await page.evaluate(() => void (location.hash = '#/epics'));
    d.act(`press ${both.notification}`);
    await until('the Board', 10_000, () => (page.url().endsWith('#/board') ? true : undefined));
    ok('a press on a notification about several opens the Board');
    if (icons() !== had) fail('there was no place for an icon, and it got one');
    await watcher(true);
    await until('the icon to come', LOOK_MS, () => (icons() > had ? true : undefined));
    await close(app);
    await visible(app, false);
    d.act('icon');
    await visible(app, true);
    await close(app);
    await visible(app, false);
    ok('a panel that comes later gets the icon, and a close keeps the app there');
    await watcher(false);
    await until('the window to come back', 3 * LOOK_MS, async () => ((await window(app))[0] ? true : undefined));
    await close(app);
    await ended(proc);
    ok('when the panel goes, the hidden window comes back');

    if (JSON.stringify(d.shown()).includes('SECRET')) fail('a notification has the text of a spec, a note or a check');
    if (forge.writes.length) fail(`Strand wrote to the forge: ${forge.writes.join(', ')}`);
    const wrong = d.said.filter((x) => x.error);
    if (wrong.length) fail(`the stand-in desktop: ${JSON.stringify(wrong)}`);
    passed = true;
    console.log('PASS');
  } finally {
    if (!passed) console.error(`the desktop saw: ${JSON.stringify(d?.said)}`);
    if (launched && proc && !over(proc)) await quitApp(launched.app).catch((e: Error) => console.error(e.message));
    await stopHost(s).catch((e: Error) => console.error(e.message));
    d?.end();
    gitea.closeAllConnections();
    gitea.close();
    if (passed) rmSync(s.box, { recursive: true, force: true });
    else console.error(`sandbox kept: ${s.box}`);
  }
}

await main();
