/**
 * End-to-end check (Linux): the app fills its window exactly, and the document never scrolls, whatever is open.
 *
 *   npm run test:window           (builds the UI first)
 *   node scripts/e2e/window.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded and a bead with more criteria than any
 * drawer shows, and measures the window (windowFit in sandbox.ts) with each chat, not started and live, each state of
 * the drawer, each page and tab, long errors, and after many steps in a mixed order. All that is wrong is listed, not
 * only the first. Three apps run side by side, each in a sandbox of its own. Set STRAND_E2E_SHOTS to a folder to keep
 * screenshots, light and dark. Needs a display, bd on PATH and git. The sandboxes are removed on a pass and kept on a
 * failure.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { ROOT, api, fail, launchApp, quitApp, run, sandbox, standIn, stopHost, windowFit, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const SIZES = [WIDE, { width: 1920, height: 1080 }, { width: 640, height: 800 }];
const VIEWS = ['board', 'epics', 'milestones', 'settings', 'settings/tools'];
const TABS = ['Story', 'Spec', 'Activity', 'Artefacts', 'Files', 'Review', 'Criteria', 'Diff', 'Session'];
/** The steps of the mixed order. The same numbers every run, so a failure comes back. */
const STEPS = 120;

const CRITERIA = Array.from({ length: 30 }, (_, i) => `- [ ] AT-${i + 1} The file has every order the filter shows, in the same order, and no other (check: node test/orders.test.ts)`).join('\n');

const ERRORS = {
  'an error with a path': 'Beads had a problem. Try again. spawn C:\\Users\\firstname.lastname\\AppData\\Local\\Programs\\Strand\\resources\\vendor\\bd\\bd.exe ENOENT',
  'a very long error': 'The tracker did not answer. '.repeat(107),
  'an error of one word': 'x'.repeat(3000),
};

/** A style that makes one box end too soon, and what windowFit has to name. */
const SHORT: Record<string, string> = Object.fromEntries(
  ['#root', '[data-slot="sidebar-wrapper"]', '.appbody', '.approw', '[data-slot="sidebar-container"]', '[data-slot="sidebar-inner"]', '.pagecol', 'main', '.chatpane'].map((sel) => [sel, `${sel} { min-height: 0 !important; max-height: 150px !important; }`]),
);
SHORT['.detail'] = '.pagecol > .detail { margin-bottom: 20px; }';
SHORT['the last part of .detail'] = '.detail > .pbody { max-height: 60px; }';

/** All that is wrong, and how many states were looked at, over the parts. */
const wrong: string[] = [];
let looked = 0;

/** The count of one part, for its line. */
class Tally {
  states = 0;
  wrong = 0;
  note(what: string): void {
    this.wrong++;
    wrong.push(what);
    console.log(`not ok ${what}`);
  }
  async look(page: Page, where: string): Promise<void> {
    this.states++;
    looked++;
    const bad = await windowFit(page);
    if (bad.length) this.note(`${where}: ${bad.join('; ')}`);
  }
  take(): string {
    const said = `${this.states} states, ${this.wrong} wrong`;
    this.states = this.wrong = 0;
    return said;
  }
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const theme of ['light', 'dark']) {
    await page.evaluate((t) => void (document.documentElement.className = t), theme);
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(dir, `${name}-${theme}.png`) });
  }
  await page.evaluate(() => void (document.documentElement.className = 'light'));
}

/** The app on the long bead's criteria, and what the parts do with it. */
async function open({ app, page }: Launched, epic: string) {
  const tally = new Tally();
  const [look, note] = [(p: Page, where: string) => tally.look(p, where), (what: string) => tally.note(what)];
  await page.setViewportSize(WIDE);
  const made = async (to: string, body: unknown) => {
    const r = await api(page, to, { method: 'POST', body });
    if (r.status >= 300) fail(`${to} answered ${r.status}: ${r.text}`);
    return (JSON.parse(r.text) as { id: string }).id;
  };
  const milestone = await made('/api/beads', { type: 'milestone', title: 'MVP' });
  const bead = await made('/api/beads', { title: 'Export orders', type: 'task', priority: 2, parent: epic, milestone, description: 'A long story. '.repeat(400), acceptance: CRITERIA });

  /** Drawn, and what watches a size has answered: two frames and a little. */
  const settle = () => page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 30)))));
  const button = (within: string, name: string | RegExp) => page.locator(within).getByRole('button', { name, exact: typeof name === 'string' });
  const go = async (view: string, open: boolean) => {
    await page.evaluate((h) => void (location.hash = h), `#/${view}${open ? `?bead=${bead}` : ''}`);
    if (open) await page.locator(`section.detail[aria-label^="Bead ${bead}:"] [role="tab"]`).first().waitFor({ state: 'attached', timeout: 20_000 });
    else await page.locator('.pagecol > .detail').waitFor({ state: 'detached', timeout: 20_000 });
    await settle();
  };
  const tab = (name: string) => page.getByRole('tab', { name, exact: true }).click();
  /** Press a button of the drawer's bar, if it has it now. */
  const press = async (name: string) => {
    const b = button('.panelbar', name);
    if (await b.count()) await b.last().evaluate((el) => (el as HTMLElement).click());
    await settle();
  };
  const size = async (to: { width: number; height: number }) => {
    await page.setViewportSize(to);
    await settle();
  };
  const chatOpen = async () => (await page.locator('.chatpane').count()) > 0;
  const closeChat = async () => {
    if (await chatOpen()) await button('.chatpane', 'Close the chat panel').click();
    await settle();
  };
  /** From a wide window: each chat's own button is on screen there. */
  const openChat = async (which: string) => {
    await size(WIDE);
    if (which === 'workspace') await button('[data-slot="sidebar"]', /^Workspace chat/).click();
    else {
      const [view, id] = which === 'epic' ? ['epics', epic] : ['milestones', milestone];
      await go(view!, false);
      await button('main', new RegExp(`^Chat for ${id}`)).first().click();
    }
    await page.locator('.chatpane').waitFor();
    await page.mouse.move(700, 20);
    await settle();
  };
  const startChat = async () => {
    await button('.chatpane', 'Start chat').click();
    await page.locator('.chatpane .xterm').waitFor({ timeout: 30_000 });
  };

  await go('board', true);
  await tab('Criteria');
  const long = await page.locator('.dbody[data-state="active"]').evaluate((el) => el.scrollHeight - el.clientHeight);
  if (long < WIDE.height) fail(`the criteria are only ${long} px longer than their tab, so the check proves nothing`);

  return { look, note, tally, app, page, epic, milestone, bead, button, settle, go, tab, press, size, chatOpen, closeChat, openChat, startChat };
}
type Opened = Awaited<ReturnType<typeof open>>;

async function chats({ look, tally, page, startChat, go, tab, press, size, closeChat, openChat }: Opened): Promise<void> {
  // AT-2: every chat, not started and live, with every state of the drawer.
  for (const live of [false, true]) {
    for (const chat of ['no', 'workspace', 'epic', 'milestone']) {
      if (chat !== 'no') await openChat(chat);
      else if (live) continue;
      if (live) await startChat();
      for (const to of SIZES) {
        await size(to);
        const where = `${to.width}x${to.height}, ${chat} chat${chat === 'no' ? '' : live ? ' live' : ' not started'}`;
        await go('board', false);
        await look(page, `${where}, no drawer`);
        await go('board', true);
        await press('Expand'); // from its bar, where the chat has the room
        await press('Shrink');
        await tab('Criteria');
        await look(page, `${where}, drawer open`);
        if (chat === 'workspace' && live) await shot(page, `open-${to.width}`);
        await press('Expand');
        await look(page, `${where}, drawer expanded`);
        await press('Shrink');
        await press('Collapse');
        await look(page, `${where}, drawer collapsed`);
        if (chat === 'workspace' && live) await shot(page, `collapsed-${to.width}`);
        await press('Expand');
      }
      await size(WIDE);
      await closeChat();
    }
  }
  console.log(`AT-2: chats and the drawer: ${tally.take()}`);
}

async function pages({ look, tally, page, settle, go, tab, press, size, openChat, startChat }: Opened): Promise<void> {
  // The measure itself: each box made short on purpose is named, with the drawer open beside the chat.
  await openChat('workspace');
  await startChat();
  await go('board', true);
  for (const [what, css] of Object.entries(SHORT)) {
    const style = await page.addStyleTag({ content: css });
    const said = await windowFit(page);
    if (!said.some((x) => x.startsWith(`${what} ends at`))) fail(`${what} made short is not noticed: ${said.join('; ') || 'nothing is said'}`);
    await style.evaluate((el) => (el as Element).remove());
  }
  await look(page, 'after the boxes made short');
  console.log(`Self-check: each of ${Object.keys(SHORT).length} boxes made short on purpose is noticed`);

  // AT-3: every page and tab, with the drawer open and collapsed beside a live chat.
  for (const to of SIZES) {
    await size(to);
    for (const view of VIEWS) {
      const where = `${to.width}x${to.height}, ${view}`;
      await go(view, false);
      await look(page, `${where}, no drawer`);
      await go(view, true);
      await press('Expand');
      await press('Shrink');
      for (const name of TABS) {
        await tab(name);
        // These ask the server first.
        if (['Artefacts', 'Files', 'Review', 'Diff'].includes(name)) await page.waitForTimeout(150);
        await settle();
        await look(page, `${where}, ${name}`);
      }
      await press('Collapse');
      await look(page, `${where}, collapsed`);
      await press('Expand');
    }
  }
  console.log(`AT-3: pages and tabs: ${tally.take()}`);
}

async function others({ look, note, tally, app, page, button, settle, go, tab, press, size, openChat, startChat }: Opened): Promise<void> {
  // What else changes the room: another title bar, zoom, a pinned sidebar, an error above the page, High contrast.
  await openChat('workspace');
  await startChat();
  await go('board', true);
  await tab('Criteria');
  const both = async (what: string) => {
    await settle();
    await look(page, `${what}, drawer open`);
    await press('Collapse');
    await look(page, `${what}, drawer collapsed`);
    await press('Expand');
  };
  const desktop = await page.evaluate(() => document.documentElement.dataset.desktop);
  for (const os of ['win32', 'darwin']) {
    await page.evaluate((o) => void (document.documentElement.dataset.desktop = o), os);
    await both(`the title bar of ${os}`);
  }
  await page.evaluate((o) => void (o === undefined ? delete document.documentElement.dataset.desktop : (document.documentElement.dataset.desktop = o)), desktop);
  await page.evaluate(() => void (document.documentElement.className = 'dark contrast'));
  await both('High contrast');
  await page.evaluate(() => void (document.documentElement.className = 'light'));
  await button('[data-slot="sidebar"]', 'Expand sidebar').click();
  await page.mouse.move(700, 20);
  await both('the sidebar pinned');
  await button('[data-slot="sidebar"]', 'Collapse sidebar').click();
  await page.mouse.move(700, 20);
  for (const [what, text] of Object.entries(ERRORS)) {
    await page.route('**/api/board', (r) => r.fulfill({ status: 500, json: { error: text } }));
    await go('epics', true);
    const alert = page.getByRole('alert').filter({ has: page.getByRole('button', { name: 'Dismiss', exact: true }) });
    await alert.waitFor({ timeout: 20_000 });
    for (const to of [WIDE, { width: 640, height: 800 }, { width: 480, height: 400 }]) {
      await size(to);
      const where = `${what} above the page at ${to.width}x${to.height}`;
      await both(where);
      const o = await alert.evaluate((el) => {
        const [box, words, button] = [el, el.querySelector('[data-slot="alert-description"]')!, el.querySelector('button')!].map((e) => e.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
        const d = el.querySelector('[data-slot="alert-description"]')!;
        const at = document.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2);
        return { tall: Math.round(box.height), under: words.right > button.left, sideways: d.scrollWidth > d.clientWidth, dismiss: !!at && el.querySelector('button')!.contains(at), scrolls: d.scrollHeight > d.clientHeight };
      });
      if (o.tall > to.height / 3 || o.under || o.sideways || !o.dismiss) note(`${where}: ${JSON.stringify(o)}`);
      if (what !== 'a very long error') continue;
      // The keyboard: Shift+Tab from Dismiss is on the words, and End shows the last of them.
      await alert.getByRole('button', { name: 'Dismiss' }).focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('End');
      await page.waitForTimeout(300);
      const left = await alert.locator('[data-slot="alert-description"]').evaluate((d) => ({ focused: d === document.activeElement, left: Math.round(d.scrollHeight - d.clientHeight - d.scrollTop) }));
      if (!o.scrolls || !left.focused || left.left > 1) note(`${where}: the keyboard does not reach its end: ${JSON.stringify({ ...o, ...left })}`);
      if (to.width !== 640) await shot(page, `error-${to.width}`);
    }
    await size(WIDE);
    await page.unroute('**/api/board');
    await go('board', true);
    await alert.waitFor({ state: 'detached' });
  }
  for (const zoom of [0.8, 1.25, 1.5]) {
    await app.evaluate(({ BrowserWindow }, z) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(z), zoom);
    await both(`zoom ${zoom}`);
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.setZoomFactor(1));
  await settle();
  console.log(`Title bars, High contrast, the sidebar, an error and zoom: ${tally.take()}`);
}

async function mixed({ look, tally, page, settle, go, tab, press, size, chatOpen, closeChat }: Opened): Promise<void> {
  // AT-3: opening, closing and sizing the two in a mixed order, over pages and window sizes.
  let seed = 7;
  const pick = <T>(of: readonly T[]): T => of[(seed = (seed * 48271) % 2147483647) % of.length]!;
  let [view, open] = ['board', true];
  const trail: string[] = [];
  const edge = async (key: string) => {
    const all = page.getByRole('separator').filter({ visible: true });
    if (!(await all.count())) return;
    const e = pick([all.first(), all.last()]);
    await e.focus();
    await page.keyboard.press(key);
  };
  const steps: Record<string, () => Promise<unknown>> = {
    'open or close the drawer': () => go(view, (open = !open)),
    'open or close the chat': async () => {
      if (await chatOpen()) return closeChat();
      await page.locator('.sessbtn').click();
      await page.getByRole('menuitem', { name: /^Workspace chat/ }).click();
    },
    'an edge to its most': () => edge('End'),
    'an edge to its least': () => edge('Home'),
    'Expand': () => press('Expand'),
    'Shrink': () => press('Shrink'),
    'Collapse': () => press('Collapse'),
    'another page': () => go((view = pick(VIEWS)), open),
    'another window size': () => size(pick([...SIZES, { width: 900, height: 800 }, { width: 1280, height: 500 }])),
  };
  for (let i = 0; i < STEPS; i++) {
    const name = pick(Object.keys(steps));
    await steps[name]!();
    // A drawer opens on its story: back to the long tab.
    const criteria = page.getByRole('tab', { name: 'Criteria', exact: true, selected: false });
    if (await criteria.isVisible()) await criteria.click();
    await settle();
    trail.push(name);
    const at = page.viewportSize()!;
    await look(page, `step ${i + 1} (${trail.slice(-3).join(', then ')}) at ${at.width}x${at.height} on ${view}`);
  }
  console.log(`AT-3: steps in a mixed order: ${tally.take()}`);
}

/** One part in an app of its own. The sandbox stays on a failure. */
async function part(name: string, work: (o: Opened) => Promise<void>): Promise<void> {
  const s = sandbox();
  standIn(s);
  let launched: Launched | undefined;
  let ok = false;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const epic = /\bepic=(\S+)/.exec(seeded)?.[1] ?? fail(`no epic in the seed output:\n${seeded}`);
    launched = await launchApp(createRequire(import.meta.url)('electron') as unknown as string, s.env, [ROOT]);
    await work(await open(launched, epic));
    await quitApp(launched.app);
    launched = undefined;
    ok = !wrong.length;
  } catch (e) {
    await launched?.page.screenshot({ path: path.join(s.box, 'failure.png') }).catch(() => undefined);
    throw new Error(`${name}: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    if (launched) await quitApp(launched.app).catch(() => launched?.app.process().kill('SIGKILL'));
    await stopHost(s);
    if (ok) rmSync(s.box, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else console.error(`sandbox kept for inspection (${name}): ${s.box}`);
  }
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:window does)');
  // Side by side, to finish sooner. Each has its own app, host and profile.
  const parts = await Promise.allSettled([part('chats', chats), part('pages', pages), part('others and mixed', async (o) => (await others(o), mixed(o)))]);
  const broken = parts.flatMap((p) => (p.status === 'rejected' ? [String((p.reason as Error).message)] : []));
  if (broken.length) fail(broken.join('\n'));
  if (wrong.length) fail(`${wrong.length} things wrong in ${looked} states`);
  console.log(`PASS: the app fills its window in all ${looked} states`);
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
