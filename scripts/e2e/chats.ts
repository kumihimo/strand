/**
 * End-to-end check (Linux): manager chats in the desktop app, from an epic, a milestone and the sidebar.
 *
 *   npm run test:chats           (builds the UI first)
 *   node scripts/e2e/chats.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded and a stand-in for claude, which
 * records its pid, folder and arguments. Set STRAND_E2E_SHOTS to a folder to keep screenshots, light and dark, wide
 * and narrow. Needs a display, bd on PATH and git. The sandbox is removed on a pass and kept on a failure.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostDir, hostFile } from '../../src/host/paths.ts';
import { ROOT, answerQuestions, api, expectWindowFit, fail, launchApp, quitApp, run, sandbox, slowReads, stopHost, until, type Launched, type Sandbox } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };

/** A screenshot in light and dark, at 1280x800 and at a narrow width. */
async function shots(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(300);
    await expectWindowFit(page, `${name} ${size}`);
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((dark) => void document.documentElement.classList.toggle('dark', dark), theme === 'dark');
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(dir, `${name}-${size}-${theme}.png`) });
    }
  }
  await page.evaluate(() => void document.documentElement.classList.remove('dark'));
  await page.setViewportSize(WIDE);
}

type Claude = { pid: number; cwd: string; args: string[] };

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The stand-in claude started since the marker was last removed, once it runs. Removes the marker. */
async function claudeStarted(s: Sandbox): Promise<Claude> {
  const c = await until('claude to start', 30_000, () => {
    if (!existsSync(s.marker)) return undefined;
    const [pid, cwd, ...args] = readFileSync(s.marker, 'utf8').trimEnd().split('\n');
    return args.includes('--name') && args.at(-1) !== '--name' ? { pid: Number(pid), cwd: cwd!, args } : undefined;
  });
  rmSync(s.marker);
  if (!alive(c.pid)) fail('claude is not running');
  return c;
}

const valueOf = (c: Claude, flag: string) => c.args[c.args.indexOf(flag) + 1];
const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });

/** Press the chat's button, then Start chat, and see the session run in the pane and the button marked live. */
async function startFrom(page: Page, s: Sandbox, opener: string, pane: string): Promise<Claude> {
  await button(page, opener).click();
  const panel = page.getByRole('complementary', { name: pane });
  await panel.waitFor({ timeout: 10_000 });
  await panel.getByRole('button', { name: 'Start chat', exact: true }).click();
  await panel.locator('.termhost .xterm').waitFor({ timeout: 30_000 });
  await panel.getByRole('button', { name: 'Stop', exact: true }).waitFor({ timeout: 10_000 });
  await button(page, `${opener} (live)`).waitFor({ timeout: 10_000 });
  const c = await claudeStarted(s);
  if (c.cwd !== s.ws) fail(`the chat runs in ${c.cwd}, not the workspace root ${s.ws}`);
  if (valueOf(c, '--name') !== pane) fail(`the session is named ${valueOf(c, '--name')}, not ${pane}`);
  await expectWindowFit(page, `${pane} open`);
  return c;
}

async function goTo(page: Page, view: string): Promise<void> {
  await page.evaluate((h) => void (location.hash = h), `#/${view}`);
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:chats does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  let ok = false;
  let launched: Launched | undefined;
  let hostPid: number | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const epic = /\bepic=(\S+)/.exec(seeded)?.[1] ?? fail(`no epic in the seed output:\n${seeded}`);
    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await page.setViewportSize(WIDE);
    answerQuestions(page, () => true);
    const made = await api(page, '/api/beads', { method: 'POST', body: { type: 'milestone', title: 'MVP' } });
    if (made.status >= 300) fail(`creating a milestone answered ${made.status}: ${made.text}`);
    const milestone = (JSON.parse(made.text) as { id: string }).id;
    const epicTitle = (JSON.parse((await api(page, `/api/beads/${epic}`)).text) as { title: string }).title;

    // AT-15: the epic's chat.
    await goTo(page, 'epics');
    const epicPane = `Chat: ${epic} ${epicTitle}`;
    const first = await startFrom(page, s, `Chat for ${epic}`, epicPane);
    hostPid = readHostFile(hostFile(hostDir(s.configDir, { STRAND_DEV: '1' }, 'linux')))?.pid ?? fail('no host.json after the chat started');
    await shots(page, 'epic-chat');
    console.log(`AT-15: the chat button of ${epic} opens the pane, Start chat runs a session, the button is marked live`);

    // AT-16: the milestone's chat, beside the epic's.
    await goTo(page, 'milestones');
    await startFrom(page, s, `Chat for ${milestone}`, `Chat: ${milestone} MVP`);
    await shots(page, 'milestone-chat');
    console.log(`AT-16: the chat button of ${milestone} opens the pane and Start chat runs a session`);

    // AT-17: the workspace's chat, from the sidebar.
    await startFrom(page, s, 'Workspace chat', 'Workspace chat');
    await page.mouse.move(700, 300);
    await goTo(page, 'board');
    await button(page, 'Expand sidebar').click();
    await page.mouse.move(700, 300);
    await shots(page, 'workspace-chat');
    await button(page, 'Collapse sidebar').click();
    await page.mouse.move(700, 300);
    await button(page, /^Sessions/).click();
    const menu = await page.getByRole('menu', { name: 'Sessions' }).textContent();
    for (const name of ['Workspace chat', `Chat: ${epic}`, `Chat: ${milestone}`]) if (!menu?.includes(name)) fail(`the Sessions menu does not list ${name}: ${menu}`);
    await page.keyboard.press('Escape');
    console.log('AT-17: Workspace chat in the sidebar opens the pane and Start chat runs a workspace session; the Sessions menu lists all three');

    // AT-18: stop, resume, stop, release and start again, on the epic's chat.
    await goTo(page, 'epics');
    await button(page, `Chat for ${epic} (live)`).click();
    const panel = page.getByRole('complementary', { name: epicPane });
    const inPanel = (name: string) => panel.getByRole('button', { name, exact: true });
    const sid = valueOf(first, '--session-id')!;
    const stop = async (c: Claude) => {
      await inPanel('Stop').click();
      await inPanel('Resume').waitFor({ timeout: 20_000 });
      await until('claude to end', 15_000, () => (alive(c.pid) ? undefined : true));
      await button(page, `Chat for ${epic}`).waitFor({ timeout: 10_000 });
    };
    await stop(first);
    const offered = await panel.getByLabel('Resume', { exact: true }).locator('option').evaluateAll((o) => o.map((x) => (x as HTMLOptionElement).value));
    if (offered.join() !== sid) fail(`Resume offers ${offered.join()}, not ${sid}`);
    await shots(page, 'stopped');
    await inPanel('Resume').click();
    await inPanel('Stop').waitFor({ timeout: 20_000 });
    const resumed = await claudeStarted(s);
    if (valueOf(resumed, '--resume') !== sid) fail(`Resume ran claude ${resumed.args.join(' ')}`);
    // What Claude Code would have written, so the release has a transcript to archive.
    const projects = path.join(s.home, '.claude', 'projects', 'demo');
    mkdirSync(projects, { recursive: true });
    writeFileSync(path.join(projects, `${sid}.jsonl`), '{"type":"user"}\n');
    await stop(resumed);
    await slowReads(page, '**/api/chats/*', 4_000);
    await inPanel('Release').click();
    await inPanel('Releasing…').waitFor({ timeout: 2_000 });
    await inPanel('Release').waitFor({ state: 'visible', timeout: 2_500 }).then(() => fail('Release can be pressed again before the panel has read that it is done'), () => {});
    await panel.getByText('Released.').waitFor({ timeout: 20_000 });
    await panel.getByLabel('Resume', { exact: true }).waitFor({ state: 'detached', timeout: 10_000 });
    if (await inPanel('Resume').count()) fail('Resume still shows after Release');
    if (!existsSync(path.join(s.ws, 'tracker', 'artefacts', epic, 'sessions', `${sid}.jsonl.gz`))) fail('the released transcript is not archived');
    await shots(page, 'released');
    await inPanel('Start chat').click();
    await inPanel('Stop').waitFor({ timeout: 20_000 });
    const fresh = await claudeStarted(s);
    const next = valueOf(fresh, '--session-id');
    if (fresh.args.includes('--resume') || !next || next === sid) fail(`Start chat after a release ran claude ${fresh.args.join(' ')}`);
    console.log('AT-18: Stop offers Resume, Resume runs the same session, Release empties the list and archives, Start chat is a new conversation');

    // Closing the pane leaves the chat running, and focus goes back to its button.
    await inPanel('Close the chat panel').click();
    await panel.waitFor({ state: 'detached' });
    if (!alive(fresh.pid)) fail('closing the pane ended the chat');
    await button(page, `Chat for ${epic} (live)`).waitFor();
    // Focus is sent in the next frame.
    const focusedLabel = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    let focused = await focusedLabel();
    for (let i = 0; i < 40 && focused !== `Chat for ${epic} (live)`; i++) {
      await page.waitForTimeout(50);
      focused = await focusedLabel();
    }
    if (focused !== `Chat for ${epic} (live)`) fail(`after closing the pane, focus is on ${focused}`);
    console.log('closing the pane leaves the chat running and puts focus back on its button');

    await quitApp(app);
    launched = undefined;
    ok = true;
  } catch (e) {
    await launched?.page.screenshot({ path: path.join(s.box, 'failure.png') }).catch(() => undefined);
    throw e;
  } finally {
    if (launched) await quitApp(launched.app).catch(() => launched?.app.process().kill('SIGKILL'));
    await stopHost(s, hostPid);
    if (ok) rmSync(s.box, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else console.error(`sandbox kept for inspection: ${s.box}`);
  }
  console.log('PASS: manager chats from Epics, Milestones and the sidebar');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
