/**
 * End-to-end check (Linux): the bead drawer on every page of the desktop app.
 *
 *   npm run test:drawer           (builds the UI first)
 *   node scripts/e2e/drawer.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded, and enough beads that every page
 * scrolls. The stand-in for claude prints 200 lines, then says which keys and sizes it gets, so the check can tell
 * the same live terminal from one that was attached again. Set STRAND_E2E_SHOTS to a folder to keep screenshots, light
 * and dark, wide and narrow. Needs a display, bd on PATH and git. The sandbox is removed on a pass and kept on a
 * failure.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { ElectronApplication, Page } from 'playwright-core';
import { LEAVE_DRAFT } from '../../ui/src/lib/route.ts';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostDir, hostFile } from '../../src/host/paths.ts';
import { ROOT, answerQuestions, api, expectWindowFit, fail, launchApp, quitApp, run, sandbox, standIn, stopHost, until, wordsOf, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };
const PAGES = ['board', 'epics', 'milestones'] as const;
type PageName = (typeof PAGES)[number];

/** What scrolls on each page: the board's columns, elsewhere the page. */
const scroller = (view: PageName) => (view === 'board' ? 'main .board' : 'main');

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((dark) => void document.documentElement.classList.toggle('dark', dark), theme === 'dark');
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(dir, `${name}-${size}-${theme}.png`) });
    }
  }
  await page.evaluate(() => void document.documentElement.classList.remove('dark'));
  await page.setViewportSize(WIDE);
  await page.waitForTimeout(300);
}

/** One screenshot in each theme, of the window as it is now: quick, for words that go again. */
async function shotNow(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const theme of ['light', 'dark', 'dark contrast']) {
    await page.evaluate((t) => void (document.documentElement.className = t), theme);
    await page.waitForTimeout(200);
    await page.screenshot({ path: path.join(dir, `${name}-${theme.split(' ').at(-1)}.png`) });
  }
  await page.evaluate(() => void (document.documentElement.className = 'light'));
}

const drawer = (page: Page, id: string) => page.locator(`section.detail[aria-label^="Bead ${id}:"]`);
const hash = (page: Page) => page.evaluate(() => location.hash);
const heading = (view: PageName) => `section[aria-label="${view[0]!.toUpperCase()}${view.slice(1)}"]`;

/** Go to a page as the engineer does, by its link in the sidebar, and wait for its beads. */
async function goTo(page: Page, view: PageName | 'settings'): Promise<void> {
  await page.locator(`[data-slot="sidebar"] a[href^="#/${view}"]`).first().click();
  await page.mouse.move(900, 100);
  if (view === 'settings') return void (await page.locator('main section[aria-label="Settings"]:not([aria-busy="true"])').waitFor({ timeout: 20_000 }));
  await page.locator(`main ${heading(view)}`).waitFor({ timeout: 20_000 });
  await page.locator('main [data-bead-id]').first().waitFor({ timeout: 20_000 });
}

async function expectHash(page: Page, want: string, what: string): Promise<void> {
  await until(`${what}: the address ${want}`, 5_000, async () => ((await hash(page)) === want ? true : undefined)).catch(async () => fail(`${what}: the address is ${await hash(page)}, not ${want}`));
}

const scrollTop = (page: Page, sel: string) => page.evaluate((q) => document.querySelector(q)!.scrollTop, sel);

/** A row's link that is on screen in the upper part of the page, so pressing it scrolls nothing. */
async function pressVisible(page: Page, sel: string): Promise<string> {
  const at = await page.evaluate((q) => {
    const box = document.querySelector(q)!.getBoundingClientRect();
    for (const el of document.querySelectorAll<HTMLElement>(`${q} [data-bead-id]`)) {
      const r = el.getBoundingClientRect();
      if (r.top > box.top + 40 && r.bottom < box.bottom - 40) return { id: el.dataset.beadId!, x: r.left + 12, y: r.top + r.height / 2 };
    }
    return undefined;
  }, sel);
  if (!at) fail(`no bead on screen in ${sel}`);
  await page.mouse.click(at.x, at.y);
  await drawer(page, at.id).locator('.panelbar').waitFor({ timeout: 20_000 });
  return at.id;
}

/** AT-1 and AT-2 on one page: open, look, close. */
async function checkPage(page: Page, view: PageName): Promise<void> {
  await goTo(page, view);
  const sel = scroller(view);
  if (view === 'board' || view === 'epics') await page.getByRole('searchbox', { name: 'Filter by id or title' }).fill('e');
  if (view === 'board') await page.getByRole('button', { name: 'Clear', exact: true }).waitFor();
  if (view === 'epics') await page.getByRole('checkbox', { name: /^Queue / }).first().click();
  const kept = () =>
    page.evaluate(() => ({
      text: document.querySelector<HTMLInputElement>('main input[type="search"]')?.value,
      ticks: document.querySelectorAll('main [role="checkbox"][aria-label^="Queue "][data-state="checked"]').length,
    }));
  const before = await kept();
  if (view === 'epics' && before.ticks !== 1) fail('no child is ticked on Epics');
  await page.evaluate((q) => void (document.querySelector(q)!.scrollTop = 70), sel);
  const top = await scrollTop(page, sel);
  if (top !== 70) fail(`${view} does not scroll (${top}), so the check proves nothing`);

  const id = await pressVisible(page, sel);
  await expectHash(page, `#/${view}?bead=${id}`, `${view}: a pressed bead`);
  if (!(await page.locator(`main ${heading(view)}`).isVisible())) fail(`${view}: the page left the screen`);
  if ((await page.locator(`main [data-bead-id="${id}"][aria-current="true"]`).count()) < 1) fail(`${view}: the open bead is not marked`);
  if ((await page.locator('main [data-bead-id][aria-current="true"]').evaluateAll((els, i) => els.some((e) => (e as HTMLElement).dataset.beadId !== i), id))) fail(`${view}: another bead is marked`);
  if ((await scrollTop(page, sel)) !== top) fail(`${view}: opening the drawer moved the page to ${await scrollTop(page, sel)}`);
  if (JSON.stringify(await kept()) !== JSON.stringify(before)) fail(`${view}: opening the drawer changed ${JSON.stringify(before)} to ${JSON.stringify(await kept())}`);
  // The bar's buttons fit at a narrow width too.
  await page.setViewportSize(NARROW);
  await page.waitForTimeout(200);
  const cut = await page.evaluate(() => ({ by: document.querySelector('button[aria-label="Close the bead"]')!.getBoundingClientRect().right - innerWidth }));
  await expectWindowFit(page, `${view} with the drawer at ${NARROW.width} px`);
  if (cut.by > 0) fail(`${view}: at ${NARROW.width} px the drawer's bar does not fit: ${JSON.stringify(cut)}`);
  await page.setViewportSize(WIDE);
  await shot(page, `${view}-open`);
  await page.evaluate((q) => void (document.querySelector(q)!.scrollTop = 70), sel);

  // The last row can be brought above the drawer, at every height of it.
  for (const press of [undefined, 'Expand', 'Shrink', 'Collapse', 'Expand']) {
    if (press) await page.locator('.panelbar').getByRole('button', { name: press, exact: true }).click();
    await page.waitForTimeout(150);
    const gap = await page.evaluate((q) => {
      const el = document.querySelector(q)!;
      const was = el.scrollTop;
      el.scrollTop = el.scrollHeight;
      const last = Math.max(...[...el.querySelectorAll('[data-bead-id]')].map((e) => e.getBoundingClientRect().bottom));
      const gap = document.querySelector('.panelbar')!.getBoundingClientRect().top - last;
      el.scrollTop = was;
      return gap;
    }, sel);
    await expectWindowFit(page, `${view}: after ${press ?? 'opening'}`);
    if (gap < 0) fail(`${view}: after ${press ?? 'opening'}, the last row stays ${-gap} px under the drawer`);
  }

  await page.getByRole('button', { name: 'Close the bead' }).click();
  await drawer(page, id).waitFor({ state: 'detached' });
  await expectHash(page, `#/${view}`, `${view}: closing`);
  if ((await scrollTop(page, sel)) !== top) fail(`${view}: closing the drawer moved the page to ${await scrollTop(page, sel)}`);
  if (JSON.stringify(await kept()) !== JSON.stringify(before)) fail(`${view}: closing the drawer changed ${JSON.stringify(before)} to ${JSON.stringify(await kept())}`);
  const focused = await page.evaluate(() => (document.activeElement as HTMLElement).dataset.beadId);
  if (focused !== id) fail(`${view}: after closing, focus is on ${focused}, not the bead's row`);
  if (view === 'board' || view === 'epics') await page.getByRole('button', { name: 'Clear', exact: true }).click();
  console.log(`AT-1, AT-2 ${view}: ${id} opens over the page and is marked; scroll ${top}, filter and ticks stay; the last row clears the drawer; closing puts focus back`);
}

type Ctx = { app: ElectronApplication; page: Page; dialogs: string[]; answer: (yes: boolean) => void; epic: string; build: string; specify: string; blocked: string; milestone: string; long: string };

/** What a review found: each runs on its own, and all that fail are named. */
async function checkDetails(c: Ctx): Promise<void> {
  const { page, dialogs, answer, build, specify, blocked } = c;
  const failed: string[] = [];
  const check = async (name: string, fn: () => Promise<string>) => {
    try {
      console.log(`${name}: ${await fn()}`);
    } catch (e) {
      failed.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.log(`not ok ${failed.at(-1)}`);
    }
    // Leave nothing for the next check to trip on.
    answer(true);
    await page.evaluate(() => void (location.hash = '#/board'));
    await page.locator('.pagecol > .detail').waitFor({ state: 'detached', timeout: 10_000 }).catch(() => undefined);
    await page.setViewportSize(WIDE);
    dialogs.splice(0);
    answer(false);
  };
  const go = async (h: string, bead?: string) => {
    await page.evaluate((x) => void (location.hash = x), h);
    if (bead) await drawer(page, bead).locator('.panelbar').waitFor({ timeout: 20_000 });
    await page.waitForTimeout(300);
  };
  const ahead = () => page.evaluate(() => navigation.entries().slice(navigation.currentEntry!.index).map((e) => new URL(e.url!).hash));
  const made = async (title: string) => (JSON.parse((await api(page, '/api/beads', { method: 'POST', body: { title, type: 'task', priority: 3, parent: c.epic, milestone: c.milestone } })).text) as { id: string }).id;

  await check('a deleted bead never comes back', async () => {
    const id = await made('Short lived');
    await go(`#/epics?bead=${id}`, id);
    await go(`#/milestones?bead=${id}`, id);
    await drawer(page, id).getByRole('button', { name: 'Actions' }).click();
    await page.getByRole('menuitem', { name: /^Delete/ }).click();
    await page.getByRole('button', { name: 'Delete bead', exact: true }).click();
    await expectHash(page, '#/milestones', 'deleting');
    await page.evaluate(() => history.back());
    await expectHash(page, '#/epics', 'back past a deleted bead');
    await page.waitForTimeout(500);
    if (await page.getByRole('alert').count()) fail(`the page says ${await page.getByRole('alert').allTextContents()}`);
    await page.reload();
    await page.evaluate((h) => void (location.hash = h), `#/milestones?bead=${id}`);
    await expectHash(page, '#/milestones', 'its address after a reload');
    return 'back, and its address after a reload, open the page with no bead and no error';
  });

  await check('the drawer follows a change made on the page', async () => {
    const id = await made('In and out');
    await go(`#/milestones?bead=${id}`, id);
    const pill = drawer(page, id).locator('a:has(.lucide-flag)');
    await pill.waitFor();
    const reads: string[] = [];
    page.on('request', (q) => void (q.method() === 'GET' && q.url().endsWith(`/api/beads/${id}`) && reads.push(q.url())));
    await page.getByRole('button', { name: `Remove ${id} from the milestone` }).click();
    await pill.waitFor({ state: 'detached', timeout: 4_000 });
    await drawer(page, id).getByRole('tab', { name: 'Activity' }).click();
    await drawer(page, id).getByLabel('Comment', { exact: true }).fill('Noted.');
    reads.splice(0);
    await drawer(page, id).getByRole('button', { name: 'Add comment' }).click();
    await drawer(page, id).getByRole('cell', { name: 'Noted.' }).waitFor({ timeout: 10_000 });
    await page.waitForTimeout(500);
    // One more can be the 15 s poll; a double reload is always two.
    if (reads.length > 1) fail(`its own write read the bead ${reads.length} times`);
    return 'Remove on its row shows at once; its own write reads the bead once';
  });

  await check('a typed note or comment is an unsaved edit', async () => {
    await go(`#/epics?bead=${specify}`, specify);
    const close = page.getByRole('button', { name: 'Close the bead' });
    const asks = async (what: string, field: ReturnType<Page['locator']>, text: string) => {
      await close.click();
      await page.waitForTimeout(300);
      await expectOne(dialogs, what);
      if ((await field.inputValue()) !== text) fail(`${what}: No lost the text`);
    };
    await page.getByRole('tab', { name: 'Criteria' }).click();
    await page.getByRole('button', { name: 'Request changes' }).click();
    const note = page.getByLabel('What should change');
    await note.fill('Please split it');
    await asks('closing with a note', note, 'Please split it');
    await page.getByRole('tab', { name: 'Spec', exact: true }).click();
    await page.getByRole('tab', { name: 'Criteria' }).click();
    if ((await note.inputValue()) !== 'Please split it' || dialogs.length) fail('a look at the spec lost the note, or asked');
    // Cancel in the form asks too. The helper answers every question: a press here as well would race with it.
    answer(true);
    await page.locator('form', { has: note }).getByRole('button', { name: 'Cancel' }).click();
    await note.waitFor({ state: 'detached', timeout: 5_000 });
    // The note goes at the press; the helper reports the question a moment later.
    await until('the question of Cancel', 5_000, () => dialogs.length || undefined);
    await page.waitForTimeout(300);
    if (dialogs.splice(0).length !== 1) fail('Cancel with a note did not ask once');
    answer(false);
    await page.getByRole('tab', { name: 'Activity' }).click();
    const comment = page.getByLabel('Comment', { exact: true });
    await comment.fill('Half a thought');
    await asks('closing with a comment', comment, 'Half a thought');
    await page.getByRole('tab', { name: 'Story' }).click();
    await page.getByRole('tab', { name: 'Activity' }).click();
    if ((await comment.inputValue()) !== 'Half a thought' || dialogs.length) fail('another tab lost the comment, or asked');
    await page.locator(`main [data-bead-id="${blocked}"]`).click();
    await page.waitForTimeout(300);
    await expectOne(dialogs, 'another bead with a comment');
    await comment.fill('');
    // The guard knows at once: typing and closing in the same task asks too.
    await comment.evaluate((el) => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, 'Quick');
      el.dispatchEvent(new InputEvent('input', { bubbles: true }));
      queueMicrotask(() => document.querySelector<HTMLElement>('button[aria-label="Close the bead"]')!.click());
    });
    await page.waitForTimeout(300);
    await expectOne(dialogs, 'typing and closing at once');
    await comment.fill('');
    await close.click();
    await drawer(page, specify).waitFor({ state: 'detached', timeout: 5_000 });
    if (dialogs.length) fail('an emptied comment still asks');
    return 'Close and another bead ask, tabs keep the text, and empty text does not ask';
  });

  await check('a refused press keeps the Forward entries', async () => {
    await go(`#/epics?bead=${specify}`, specify);
    await go(`#/board?bead=${specify}`);
    await page.evaluate(() => history.back());
    await expectHash(page, `#/epics?bead=${specify}`, 'back');
    await page.getByRole('tab', { name: 'Activity' }).click();
    await page.getByLabel('Comment', { exact: true }).fill('Half a thought');
    const before = await ahead();
    await page.getByRole('button', { name: 'Close the bead' }).click();
    await until('the question', 5_000, () => dialogs.length || undefined);
    await page.locator(`main [data-bead-id="${blocked}"]`).click();
    await until('the second question', 5_000, () => dialogs.length > 1 || undefined);
    await page.waitForTimeout(300);
    if (dialogs.splice(0).length !== 2) fail('the two presses did not each ask once');
    if (before.length < 2 || JSON.stringify(await ahead()) !== JSON.stringify(before)) fail(`forward held ${before.join(' ')}, now ${(await ahead()).join(' ')}`);
    answer(true);
    await page.getByRole('button', { name: 'Close the bead' }).click();
    await drawer(page, specify).waitFor({ state: 'detached', timeout: 5_000 });
    if (dialogs.length !== 1) fail(`Yes asked ${dialogs.length} times`);
    return `Forward still goes to ${before.slice(1).join(' ')}; Yes asks once`;
  });

  await check('Start session at 900 px shows the prompt', async () => {
    await page.setViewportSize({ width: 900, height: 800 });
    await go(`#/epics?bead=${blocked}`, blocked);
    await drawer(page, blocked).getByRole('button', { name: 'Start session', exact: true }).click();
    await shows(page, 'LINE-200');
    await page.waitForTimeout(300);
    const under = await page.evaluate(() => document.querySelector('.pagecol .termhost')!.getBoundingClientRect().bottom - document.querySelector('.pbody')!.getBoundingClientRect().bottom);
    if (under > 1) fail(`the end of the terminal is ${Math.round(under)} px below the drawer`);
    return 'the end of the terminal is in view';
  });

  await check('chat and drawer share a narrow window', async () => {
    const chat = page.getByRole('complementary', { name: 'Workspace chat' });
    const heights = () => page.evaluate(() => ['.pagecol > main', '.pagecol > .detail', '.chatpane'].map((q) => Math.round(document.querySelector(q)!.getBoundingClientRect().height)));
    await go(`#/board?bead=${build}`, build);
    await page.setViewportSize(NARROW);
    const opener = page.locator('.sessbtn');
    await opener.click();
    await page.getByRole('menuitem', { name: /Workspace chat/ }).click();
    await chat.locator('.xterm').waitFor({ timeout: 20_000 });
    await page.waitForTimeout(400);
    const said: string[] = [];
    const expectShare = async (what: string, bar: 1 | 2) => {
      const h = await heights();
      said.push(`${what} ${h.join('/')}`);
      await expectWindowFit(page, what);
      if (h[0]! < 240 || h[bar]! > 60 || h[3 - bar]! < 300) fail(`${what}: page, drawer and chat are ${h.join(', ')} px high`);
      if (!(await page.evaluate(() => [...document.querySelectorAll('main .board [data-bead-id]')].some((e) => e.getBoundingClientRect().bottom <= document.querySelector('main')!.getBoundingClientRect().bottom)))) fail(`${what}: no whole card shows`);
    };
    await expectShare('chat opened', 1);
    await shot(page, 'chat-front');
    await page.setViewportSize(NARROW);
    await page.waitForTimeout(300);
    const live = await page.evaluate(() => { for (const x of document.querySelectorAll('.xterm')) (x as unknown as { e2e: boolean }).e2e = true; return document.querySelectorAll('.xterm').length; });
    await page.locator('.panelbar').getByRole('button', { name: 'Expand', exact: true }).click();
    await page.waitForTimeout(300);
    await expectShare('drawer expanded', 2);
    await shot(page, 'drawer-front');
    await page.setViewportSize(NARROW);
    await page.waitForTimeout(300);
    await chat.getByRole('button', { name: 'Expand the chat' }).click();
    await page.waitForTimeout(300);
    await expectShare('chat expanded', 1);
    if (!(await page.evaluate(() => !!document.activeElement?.closest('.chatpane')))) fail('expanding the chat lost the focus');
    if (live !== 2 || (await page.evaluate(() => [...document.querySelectorAll('.xterm')].filter((x) => (x as unknown as { e2e?: boolean }).e2e).length)) !== 2) fail('a terminal was made again');
    await page.setViewportSize(WIDE);
    await page.waitForTimeout(300);
    const wide = await heights();
    if (wide[1]! < 300 || wide[2]! < 600) fail(`wide again, page, drawer and chat are ${wide.join(', ')} px high`);
    await chat.getByRole('button', { name: 'Close the chat panel' }).click();
    return said.join('; ');
  });

  await check('keyboard and screen reader', async () => {
    await go('#/epics');
    const row = page.locator(`main [data-bead-id="${blocked}"]`);
    await row.waitFor();
    await row.focus();
    await page.keyboard.press('Enter');
    const region = page.getByRole('region', { name: new RegExp(`^Bead ${blocked.replace(/\./g, '\\.')}: Add export audit log`) });
    await region.waitFor({ timeout: 10_000 });
    const pane = () => page.evaluate(() => { const a = document.activeElement!; return a.closest('.chatpane') ? 'chat' : a.closest('.pagecol > .detail') ? 'drawer' : a.closest('main') ? 'page' : a.tagName; });
    if ((await pane()) !== 'page') fail('opening took the focus from the row');
    const said = page.getByRole('status').filter({ hasText: `Bead ${blocked} opened` });
    await said.waitFor({ state: 'attached', timeout: 3_000 });
    await page.keyboard.press('F6');
    if ((await pane()) !== 'drawer') fail(`F6 went to ${await pane()}`);
    await page.keyboard.press('Shift+F6');
    if ((await page.evaluate(() => (document.activeElement as HTMLElement).dataset.beadId)) !== blocked) fail('Shift+F6 did not go back to the row');
    await page.getByRole('button', { name: /^Workspace chat/ }).first().click();
    await page.locator('.chatpane .xterm').waitFor({ timeout: 20_000 });
    await until('focus in the chat', 5_000, async () => ((await page.evaluate(() => !!document.activeElement?.closest('.chatpane .xterm'))) ? true : undefined));
    await page.keyboard.press('F6');
    if (!(await page.evaluate(() => !!document.activeElement?.closest('.xterm')))) fail('F6 left a terminal: it belongs to the program');
    await page.keyboard.press('Control+Shift+F6');
    const order: string[] = [];
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('F6');
      order.push(await pane());
    }
    if (order.join() !== 'page,drawer,chat') fail(`F6 goes ${order.join()}`);
    // A pane that gets the focus itself has an outline, in each theme.
    for (const theme of ['light', 'dark', 'dark contrast']) {
      const bare = await page.evaluate((t) => {
        document.documentElement.className = t;
        return ['.pagecol > main', '.pagecol > .detail', '.chatpane'].filter((q) => {
          const el = document.querySelector<HTMLElement>(q)!;
          el.focus();
          const s = getComputedStyle(el);
          return document.activeElement !== el || s.outlineStyle !== 'solid' || parseFloat(s.outlineWidth) < 2;
        });
      }, theme);
      if (bare.length) fail(`${theme}: no focus outline on ${bare.join(', ')}`);
      await page.locator('.pagecol > main').focus();
      if (process.env.STRAND_E2E_SHOTS) await page.screenshot({ path: path.join(process.env.STRAND_E2E_SHOTS, `focus-page-${theme.split(' ').at(-1)}.png`) });
    }
    await page.evaluate(() => void (document.documentElement.className = 'light'));
    await page.getByRole('button', { name: 'Close the chat panel' }).click();
    return `the drawer is a named region, opening it is announced, F6 goes ${order.join(', ')}, and a terminal keeps F6`;
  });

  await check('a press on the id copies it', () => checkCopy(c, go));
  if (failed.length) fail(`${failed.length} failed:\n${failed.join('\n')}`);
}

/** The id of the bead: in the bar, as a pill in the details, and on the strip of folded details. */
async function checkCopy({ app, page, build, blocked, long }: Ctx, go: (h: string, bead?: string) => Promise<void>): Promise<string> {
  const FAILED = 'Not copied. The id is selected: press Ctrl+C or ⌘C.';
  const held = () => app.evaluate(({ clipboard }) => clipboard.readText());
  const put = (text: string) => app.evaluate(({ clipboard }, t) => clipboard.writeText(t), text);
  const ids = (id: string) => drawer(page, id).getByRole('button', { name: `Copy ${id}`, exact: true });
  const bar = (id: string) => page.locator('.panelbar').getByRole('button', { name: `Copy ${id}`, exact: true });
  const tip = page.locator('[data-slot="tooltip-content"]');
  /** What is on screen in the tooltip, without the copy of it that Radix keeps for a screen reader. */
  const shown = () => tip.evaluateAll((els) => els.map((e) => [...e.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join('')));
  const status = () => page.locator('.detail .copyid + [role="status"]').evaluateAll((els) => els.map((e) => e.textContent).filter(Boolean));
  const says = (what: string, want: string) =>
    until(what, 3_000, async () => ((await shown()).join('|') === want && (await status()).join('|') === want ? true : undefined)).catch(async () => fail(`${what}: the tooltip reads "${(await shown()).join('|')}" and the live region "${(await status()).join('|')}", not "${want}"`));
  const quiet = (what: string) => until(what, 4_000, async () => ((await status()).length || (await shown()).some((t) => !t.startsWith('Copy ')) ? undefined : true)).catch(async () => fail(`${what}: it still says ${JSON.stringify([await shown(), await status()])}`));
  const places = () => page.evaluate(() => JSON.stringify([...document.querySelectorAll('.panelbar, .panelbar *, .detail .left > :first-child *')].filter((e) => !e.closest('[role="status"]')).map((e) => { const r = e.getBoundingClientRect(); return [r.x, r.y, r.width, r.height]; })));
  const copies = async (what: string, id: string, press: () => Promise<void>) => {
    await put('before');
    await press();
    await says(what, 'Copied.');
    // "Copied" can be the one before it.
    await until(what, 3_000, async () => ((await held()) === id ? true : undefined)).catch(async () => fail(`${what}: the clipboard holds ${JSON.stringify(await held())}, not ${id}`));
  };
  const away = () => page.mouse.move(900, 100);
  /** The tooltips that can be seen. */
  const drawn = () => tip.evaluateAll((els) => els.filter((e) => getComputedStyle(e).visibility === 'visible' && getComputedStyle(e).display !== 'none').map((e) => e.firstChild!.textContent));
  const undrawn = async (what: string) => {
    for (let i = 0; i < 8; i++) {
      const d = await drawn();
      if (d.some((t) => !t!.startsWith('Hide') && !t!.startsWith('Show'))) fail(`${what}: "${d.join()}" is drawn for an id that is not on screen`);
      await page.waitForTimeout(100);
    }
  };
  const refuse = (after: number) => page.evaluate((ms) => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: () => new Promise((_, no) => setTimeout(() => no(new Error('denied')), ms)) } }), after);
  const mend = () => page.evaluate(() => void delete (navigator as unknown as { clipboard?: unknown }).clipboard);
  const selection = () => page.evaluate(() => String(getSelection()));

  await go(`#/board?bead=${build}`, build);
  await away();
  if ((await ids(build).count()) !== 2) fail(`${await ids(build).count()} buttons copy the id, not the bar's and the pill`);
  if ((await page.locator('.detail .copyid + [role="status"][class~="sr-only"]').count()) !== 2) fail('the live region is not there before a copy');
  const look = () => bar(build).evaluate((e) => { const s = getComputedStyle(e); return { cursor: s.cursor, bg: s.backgroundColor, tag: e.tagName, high: e.getBoundingClientRect().height }; });
  const rest = await look();
  await bar(build).hover();
  await until('the hover', 3_000, async () => ((await look()).bg !== rest.bg ? true : undefined)).catch(() => fail('the hover changes nothing'));
  if (rest.cursor !== 'pointer' || rest.tag !== 'BUTTON' || rest.high < 24) fail(`the id is ${JSON.stringify(rest)}`);
  await until('the tooltip', 3_000, async () => ((await shown()).join() === `Copy ${build}` ? true : undefined)).catch(async () => fail(`the tooltip reads "${(await shown()).join()}"`));
  await away();
  await page.waitForTimeout(400);
  const before = await places();
  await put('before');
  await bar(build).click();
  await says('a click in the bar', 'Copied.');
  await away();
  if ((await shown()).join() !== 'Copied.') fail('"Copied." goes with the pointer');
  if ((await places()) !== before) fail('the bar or the pills moved while it said Copied');
  await shotNow(page, 'copied');
  if ((await held()) !== build) fail(`the clipboard holds ${JSON.stringify(await held())}, not ${build}`);
  await quiet('after two seconds');
  await copies('a click on the pill', build, () => ids(build).nth(1).click());
  await away();
  await quiet('the pill, after two seconds');

  // Enter and Space, one soon after the other: each is said.
  await page.locator('.detail').focus();
  await page.keyboard.press('Tab');
  if (!(await bar(build).evaluate((e) => e === document.activeElement && e.matches(':focus-visible')))) fail('Tab in the drawer does not go to the id first');
  await shotNow(page, 'copy-focus');
  await page.evaluate(() => {
    const w = window as unknown as { said: string[] };
    w.said = [];
    for (const r of document.querySelectorAll('.detail .copyid + [role="status"]')) new MutationObserver((l) => l.forEach((m) => m.addedNodes.forEach((n) => w.said.push(n.textContent!)))).observe(r, { childList: true, subtree: true, characterData: true });
  });
  await copies('Enter', build, () => page.keyboard.press('Enter'));
  await copies('Space', build, () => page.keyboard.press('Space'));
  await until('the second one said', 2_000, async () => ((await page.evaluate(() => (window as unknown as { said: string[] }).said.join())) === 'Copied.,Copied.' ? true : undefined)).catch(() => fail('a second copy is not said again'));
  if (!(await bar(build).evaluate((e) => e === document.activeElement))) fail('a copy moved the focus');
  // Escape takes the words away and leaves the drawer.
  await page.keyboard.press('Escape');
  await quiet('Escape');
  if (!(await drawer(page, build).isVisible())) fail('Escape closed the drawer');

  // A hand is not still: a press that moves a little copies too, wherever it is on the id, and selects nothing.
  const box = (await bar(build).locator('span').boundingBox())!;
  const slip = async (from: number, by: number) => {
    await page.mouse.move(box.x + box.width * from, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * from + by, box.y + box.height / 2, { steps: 3 });
    await page.mouse.up();
  };
  for (const by of [3, 6, -6]) {
    for (const from of [0.1, 0.3, 0.5, 0.7, 0.9]) {
      await copies(`a press at ${from} of the id that moves ${by} px`, build, () => slip(from, by));
      const part = await page.evaluate(() => String(getSelection()));
      if (part) fail(`a press that moves ${by} px selects "${part}"`);
    }
  }
  await away();
  await quiet('after those');

  // The details folded: the strip has the id too.
  await copies('the pill before it is hidden', build, () => ids(build).nth(1).click());
  await page.getByRole('button', { name: 'Hide details' }).click();
  await undrawn('Hide details');
  if ((await status()).length) fail('a hidden pill still says Copied');
  await copies('a click on the strip', build, () => page.locator('.strip .copyid').click());
  await away();
  await shotNow(page, 'copied-strip');
  await quiet('the strip, after two seconds');
  await page.getByRole('button', { name: 'Show details' }).click();
  // The whole drawer folded.
  await page.locator('.panelbar').getByRole('button', { name: 'Collapse', exact: true }).click();
  await copies('a click in the folded drawer', build, () => bar(build).click());
  await page.locator('.panelbar').getByRole('button', { name: 'Expand', exact: true }).click();

  // Too narrow for the bar's id: it goes while it says Copied.
  await copies('the bar before it is narrow', build, () => bar(build).click());
  await page.setViewportSize({ width: 370, height: 800 });
  await bar(build).waitFor({ state: 'hidden', timeout: 3_000 });
  await undrawn('a narrow bar');
  await page.setViewportSize(WIDE);
  await page.waitForTimeout(300);
  await quiet('the narrow bar');

  // The next bead has nothing of it.
  await copies('before the next bead', build, () => bar(build).click());
  await page.evaluate((h) => void (location.hash = h), `#/board?bead=${blocked}`);
  await drawer(page, blocked).waitFor();
  if ((await status()).length || (await shown()).includes('Copied.')) fail('the next bead says Copied');
  await quiet('the next bead');

  // A clipboard that refuses, and none at all.
  for (const [how, value] of [['refuses', 'refuse'], ['is missing', 'none']] as const) {
    await put('before');
    await page.evaluate((v) => Object.defineProperty(navigator, 'clipboard', { configurable: true, value: v === 'none' ? undefined : { writeText: () => Promise.reject(new Error('denied')) } }), value);
    await bar(blocked).click();
    await says(`a clipboard that ${how}`, FAILED);
    if ((await held()) !== 'before') fail(`a clipboard that ${how} now holds ${await held()}`);
    if (value === 'refuse') await shotNow(page, 'copy-failed');
    await away();
    await page.waitForTimeout(2_500);
    await says(`a clipboard that ${how}, later`, FAILED);
if ((await selection()) !== blocked) fail(`selected: ${await selection()}`);
    await page.keyboard.press('Control+C');
    await until('Ctrl+C', 3_000, async () => ((await held()) === blocked ? true : undefined)).catch(async () => fail(`Ctrl+C after a failure copied ${JSON.stringify(await held())}`));
    await mend();
    // The id is still selected, and a press copies again.
    await copies(`after it ${how}`, blocked, () => bar(blocked).click());
    await quiet('that one');
  }

  // What the failure says is true after a double click and a press that moves too.
  await refuse(0);
  await bar(blocked).dblclick();
  await says('a double click that fails', FAILED);
  await page.waitForTimeout(300);
  if ((await selection()) !== blocked) fail(`after a double click "${await selection()}" is selected`);
  await slip(0.3, 6);
  await page.waitForTimeout(300);
  await says('a press on the selected id that moves', FAILED);
  if ((await selection()) !== blocked) fail(`after a press that moves "${await selection()}" is selected`);
  // A failure that comes late takes nothing from what has the focus by then.
  await page.locator('.pagecol > main').focus();
  await quiet('the focus elsewhere');
  await refuse(600);
  await bar(blocked).click();
  const field = page.getByRole('searchbox', { name: 'Filter by id or title' });
  await field.fill('export');
  await field.selectText();
  await page.waitForTimeout(1_000);
  await page.keyboard.type('demo');
  if ((await field.inputValue()) !== 'demo') fail(`a late failure took the selection from the filter: it reads "${await field.inputValue()}"`);
  if ((await status()).length) fail('a late failure speaks of an id that is not selected');
  await field.fill('');
  await mend();

  // A long id at 640 px is cut on screen only. Its tooltip has all of it.
  await go(`#/board?bead=${long}`, long);
  await page.setViewportSize(NARROW);
  await page.waitForTimeout(300);
  await expectWindowFit(page, 'a long id at 640 px');
  await bar(long).hover();
  await until('the tooltip of a long id', 3_000, async () => ((await shown()).join() === `Copy ${long}` ? true : undefined));
  const over = await tip.first().evaluate((e) => {
    const text = document.createRange();
    text.selectNodeContents(e.firstChild!);
    return text.getBoundingClientRect().right - e.getBoundingClientRect().right;
  });
  await shotNow(page, 'long-hint');
  if (over > 0) fail(`a long id runs ${Math.round(over)} px out of its tooltip`);
  await copies('a long id at 640 px', long, () => bar(long).click());
  await shotNow(page, 'copied-long');
  await quiet('the long id');
  await copies('its pill', long, () => ids(long).nth(1).click());
  return 'by click, Enter and Space, from the bar, the pill and the strip; Copied is said each time and goes; a failure says so and leaves the id selected';
}

async function expectOne(dialogs: string[], what: string): Promise<void> {
  await until('the question', 5_000, () => dialogs.length || undefined).catch(() => undefined);
  const got = dialogs.splice(0);
  if (got.length !== 1 || got[0] !== wordsOf(LEAVE_DRAFT)) fail(`${what}: asked ${JSON.stringify(got)}`);
}

/** Text on the terminal's screen now. */
const screen = (page: Page, within = '.pagecol') => page.evaluate((w) => [...document.querySelectorAll(`${w} .xterm-rows > div`)].map((d) => d.textContent).join('\n'), within);
const shows = (page: Page, text: string, within?: string) => until(`${text} on the terminal`, 15_000, async () => ((await screen(page, within)).includes(text) ? true : undefined));

/** Scroll the bead's terminal back to its first lines. */
async function scrollBack(page: Page): Promise<void> {
  await page.locator('.pagecol .termhost').hover();
  await until('the first lines of the terminal', 15_000, async () => {
    await page.mouse.wheel(0, -2000);
    return /^LINE-1\D*$/m.test(await screen(page)) ? true : undefined;
  });
  await page.waitForTimeout(300);
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:drawer does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  standIn(s);
  let ok = false;
  let launched: Launched | undefined;
  let hostPid: number | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const [epic, build, specify, verify, blocked] = [id('epic'), id('build'), id('specify'), id('verify'), id('blocked')];
    const tracker = path.join(s.ws, 'tracker');
    const bd = (...args: string[]) => run('bd', args, s.env, tracker);
    for (let i = 1; i <= 24; i++) await bd('create', `Filler card ${i}`, '--type', 'task', '--priority', '3', '--parent', epic);
    // As long as an id can be.
    const long = `${epic.slice(0, epic.lastIndexOf('-'))}-`.padEnd(64, 'long');
    await bd('create', 'A long id', '--type', 'task', '--id', long);

    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await page.setViewportSize(WIDE);
    const dialogs: string[] = [];
    let answer = false;
    page.on('dialog', (d) => {
      // The app asks about a reload in its own dialog; the browser's empty one is Playwright's view of the same.
      void (answer ? d.accept() : d.dismiss()).catch(() => undefined);
    });
    answerQuestions(page, () => answer, (words) => dialogs.push(words));
    const expectAsked = (what: string) => expectOne(dialogs, what);
    const sockets: string[] = [];
    page.on('websocket', (w) => void (w.url().includes('/api/terminals/') && sockets.push(w.url())));

    const made = await api(page, '/api/beads', { method: 'POST', body: { type: 'milestone', title: 'MVP' } });
    if (made.status >= 300) fail(`creating a milestone answered ${made.status}: ${made.text}`);
    const milestone = (JSON.parse(made.text) as { id: string }).id;
    const beads = (JSON.parse((await api(page, '/api/board')).text) as { cards: { id: string; type: string; stage: string }[] }).cards;
    const put = await api(page, '/api/milestones/assign', { method: 'POST', body: { ids: beads.filter((b) => b.type === 'task' && b.stage === 'backlog').map((b) => b.id), milestone } });
    if (put.status >= 300) fail(`filling the milestone answered ${put.status}: ${put.text}`);

    for (const view of PAGES) await checkPage(page, view);

    // AT-3: a live terminal, taken through every page.
    await goTo(page, 'epics');
    await page.locator(`main [data-bead-id="${build}"]`).click();
    await drawer(page, build).getByRole('button', { name: 'Start session', exact: true }).click();
    await shows(page, 'LINE-200');
    const pid = Number(readFileSync(s.marker, 'utf8'));
    hostPid = readHostFile(hostFile(hostDir(s.configDir, { STRAND_DEV: '1' }, 'linux')))?.pid ?? fail('no host.json after the session started');
    await page.waitForTimeout(500);
    await page.keyboard.press('a');
    await shows(page, 'KEY-61');
    // Read back in the scrollback: a new attach would start at the end again.
    await scrollBack(page);
    const kept = await screen(page);
    const mark = () => page.evaluate(() => (document.querySelector('.pagecol .xterm') as unknown as { e2e?: boolean } | null)?.e2e);
    await page.evaluate(() => void ((document.querySelector('.pagecol .xterm') as unknown as { e2e: boolean }).e2e = true));
    const opened = sockets.length;
    const sized = (await api(page, '/api/terminals')).text;
    for (const view of ['milestones', 'board', 'settings', 'epics'] as const) {
      await goTo(page, view);
      await expectHash(page, `#/${view}?bead=${build}`, `moving to ${view}`);
      await page.waitForTimeout(300);
      if (!(await drawer(page, build).isVisible())) fail(`${view}: the bead closed`);
      if ((await mark()) !== true) fail(`${view}: the terminal was made again`);
      if ((await screen(page)) !== kept) fail(`${view}: the terminal's screen changed:\n${await screen(page)}`);
    }
    if (sockets.length !== opened) fail(`moving between pages opened ${sockets.length - opened} more terminal sockets`);
    const terminals = JSON.parse((await api(page, '/api/terminals')).text) as { terminals: { id: string; beadId: string; exited?: unknown }[] };
    if (terminals.terminals.length !== 1 || terminals.terminals[0]!.exited || terminals.terminals[0]!.id !== (JSON.parse(sized) as typeof terminals).terminals[0]!.id) fail(`the terminals are now ${JSON.stringify(terminals)}`);
    if (Number(readFileSync(s.marker, 'utf8')) !== pid) fail('claude was started again');
    process.kill(pid, 0);
    await page.locator('.pagecol .xterm textarea').focus();
    await page.keyboard.press('b');
    await shows(page, 'KEY-62');
    await shows(page, 'KEY-61');
    console.log(`AT-3: across four pages the same claude (pid ${pid}), terminal and socket stay, with the scrollback where it was, and it still takes keys`);
    await shot(page, 'epics-terminal');
    await goTo(page, 'settings');
    await shot(page, 'settings-terminal');
    await goTo(page, 'epics');

    // The chat beside it: each pane gets its own keys, Escape included, and Ctrl+Shift+F6 leaves to its own controls.
    await page.getByRole('button', { name: 'Workspace chat', exact: true }).click();
    await page.mouse.move(700, 300);
    const chat = page.getByRole('complementary', { name: 'Workspace chat' });
    await chat.getByRole('button', { name: 'Start chat', exact: true }).click();
    await shows(page, 'LINE-200', '.chatpane');
    await page.waitForTimeout(500);
    await page.keyboard.press('Escape');
    await shows(page, 'KEY-1b', '.chatpane');
    if ((await screen(page)).includes('KEY-1b')) fail('Escape in the chat reached the bead');
    await page.locator('.pagecol .xterm textarea').focus();
    await page.keyboard.press('Escape');
    await shows(page, 'KEY-1b');
    if ((await screen(page, '.chatpane')).split('KEY-1b').length !== 2) fail('Escape in the bead reached the chat');
    if (!(await drawer(page, build).isVisible()) || !(await chat.isVisible())) fail('Escape closed a pane');
    // Also right after a copy.
    await page.locator('.panelbar').getByRole('button', { name: `Copy ${build}`, exact: true }).click();
    await page.locator('.detail [role="status"]', { hasText: /^Copied\.$/ }).waitFor({ state: 'attached', timeout: 3_000 });
    await page.locator('.pagecol .xterm textarea').focus();
    await page.keyboard.press('Escape');
    await until('Escape in the terminal after a copy', 5_000, async () => ((await screen(page)).split('KEY-1b').length === 3 ? true : undefined));
    await page.keyboard.press('Control+Shift+F6');
    if (!(await page.evaluate(() => !!document.activeElement?.closest('.pagecol .session')))) fail('Ctrl+Shift+F6 left the bead for another pane');
    for (const [name, size] of [['1280', WIDE], ['1000', { width: 1000, height: 800 }]] as const) {
      await page.setViewportSize(size);
      await page.waitForTimeout(300);
      const o = await page.evaluate(() => {
        const box = (q: string) => document.querySelector(q)!.getBoundingClientRect();
        const [main, detail, chat] = [box('.pagecol > main'), box('.pagecol > .detail'), box('.chatpane')];
        const over = (a: DOMRect, b: DOMRect) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
        return { overlap: over(main, detail) || over(detail, chat) || over(main, chat), heights: [main.height, detail.height, chat.height].map(Math.round), off: Math.max(detail.right, chat.right) > innerWidth + 1 || chat.bottom > innerHeight + 1 || detail.bottom > innerHeight + 1 };
      });
      await expectWindowFit(page, `chat and drawer at ${name} px`);
      if (o.overlap || o.off || Math.min(...o.heights) < 90) fail(`${name}: page, drawer and chat do not fit: ${JSON.stringify(o)}`);
      for (const b of ['Relations', 'Actions', 'Edit']) {
        const clipped = await drawer(page, build).getByRole('button', { name: b, exact: true }).evaluate((el) => el.getBoundingClientRect().right - el.closest('.left')!.getBoundingClientRect().right);
        if (clipped > 0) fail(`${name}: ${b} is cut off by ${clipped} px`);
      }
      // The whole terminal can be brought into the drawer, or it fills it once the details are hidden.
      const term = () =>
        page.evaluate(() => {
          const host = document.querySelector('.pagecol .termhost')!;
          host.scrollIntoView({ block: 'nearest' });
          const [h, b] = [host.getBoundingClientRect(), document.querySelector('.pbody')!.getBoundingClientRect()];
          return Math.round(Math.min(h.bottom, b.bottom) - Math.max(h.top, b.top));
        });
      const withDetails = await term();
      await page.getByRole('button', { name: 'Hide details' }).click();
      await page.waitForTimeout(300);
      const alone = await term();
      if (withDetails < 200 || alone < 100) fail(`${name}: the terminal shows ${withDetails} px, ${alone} px with the details hidden`);
      await page.getByRole('button', { name: 'Show details' }).click();
      await page.waitForTimeout(300);
      console.log(`chat and drawer at ${name} px: page, drawer and chat are ${o.heights.join(', ')} px high`);
    }
    await page.setViewportSize(WIDE);
    await shot(page, 'epics-terminal-chat');
    await chat.getByRole('button', { name: 'Close the chat panel' }).click();
    await chat.waitFor({ state: 'detached' });
    console.log('Escape and Ctrl+Shift+F6 go to the pane with the focus; neither closes the other');

    // AT-4: every way to open a bead writes the same address; back, forward and reload restore page and bead.
    await page.getByRole('button', { name: 'Close the bead' }).click();
    await goTo(page, 'board');
    await page.locator(`main [data-bead-id="${specify}"]`).first().click();
    await expectHash(page, `#/board?bead=${specify}`, 'Board');
    await goTo(page, 'epics');
    await page.locator(`main [data-bead-id="${blocked}"]`).click();
    await expectHash(page, `#/epics?bead=${blocked}`, 'another bead');
    await drawer(page, blocked).getByRole('group', { name: 'Relations' }).getByRole('link', { name: new RegExp(build.replace(/\./g, '\\.')) }).click();
    await expectHash(page, `#/epics?bead=${build}`, 'a relation');
    await page.getByRole('button', { name: 'Close the bead' }).click();
    await expectHash(page, '#/epics', 'closing');
    await page.getByRole('button', { name: /^Sessions/ }).click();
    await page.getByRole('menuitem', { name: new RegExp(build.replace(/\./g, '\\.')) }).click();
    await expectHash(page, `#/epics?bead=${build}`, 'the Sessions menu');
    await until('focus in the terminal', 10_000, async () => ((await page.evaluate(() => !!document.activeElement?.closest('.pagecol .xterm'))) ? true : undefined));
    await page.keyboard.press('c');
    await shows(page, 'KEY-63');
    const trail = [`#/epics`, `#/epics?bead=${build}`, `#/epics?bead=${blocked}`, `#/epics?bead=${specify}`, `#/board?bead=${specify}`, `#/board`];
    const beadOf = (h: string) => /bead=(.*)$/.exec(h)?.[1];
    const expectAt = async (h: string, what: string) => {
      await expectHash(page, h, what);
      const view = /#\/(\w+)/.exec(h)![1] as PageName;
      await page.locator(`main ${heading(view)}`).waitFor({ timeout: 20_000 });
      const b = beadOf(h);
      if (b) await drawer(page, b).locator('.panelbar').waitFor({ timeout: 20_000 });
      else await page.locator('.pagecol > .detail').waitFor({ state: 'detached', timeout: 5_000 });
    };
    for (const h of trail) {
      await page.evaluate(() => history.back());
      await expectAt(h, 'back');
    }
    for (const h of trail.slice(0, -1).reverse()) {
      await page.evaluate(() => history.forward());
      await expectAt(h, 'forward');
    }
    await page.evaluate(() => history.back());
    await expectAt(`#/epics?bead=${build}`, 'back');
    await page.reload();
    await expectAt(`#/epics?bead=${build}`, 'reload');
    await shows(page, 'KEY-63');
    await page.evaluate((h) => void (location.hash = h), `#/board/${encodeURIComponent(verify)}`);
    await drawer(page, verify).locator('.panelbar').waitFor({ timeout: 20_000 });
    if (!(await page.locator(`main ${heading('board')}`).isVisible())) fail('an old bead address does not open the board');
    console.log('AT-4: Board, Epics, relations and the Sessions menu write page and bead; back, forward and reload restore both; an old #/board/<id> opens');

    // New bead opens on the page it was made from.
    await goTo(page, 'milestones');
    await page.getByRole('button', { name: '+ New bead' }).click();
    const form = page.getByRole('dialog');
    await form.locator('#nb-title').fill('Made on Milestones');
    await form.locator('#nb-parent').selectOption(epic);
    await form.getByRole('button', { name: /^Create/ }).click();
    const fresh = await until('the new bead in the address', 20_000, async () => {
      const h = await hash(page);
      return h.startsWith('#/milestones?bead=') && beadOf(h) !== verify ? beadOf(h) : undefined;
    });
    await drawer(page, fresh).locator('.panelbar').waitFor({ timeout: 20_000 });
    // Deleting it closes the drawer and leaves no address of it to go back to.
    await drawer(page, fresh).getByRole('button', { name: 'Actions' }).click();
    await page.getByRole('menuitem', { name: /^Delete/ }).click();
    await page.getByRole('button', { name: 'Delete bead', exact: true }).click();
    await expectHash(page, '#/milestones', 'deleting');
    await page.evaluate(() => history.back());
    await expectAt(`#/milestones?bead=${verify}`, 'back after a delete');
    console.log('New bead opens in the drawer on the page it was made from; deleting it closes the drawer');

    // AT-5: an unsaved edit.
    await goTo(page, 'epics');
    await page.locator(`main [data-bead-id="${specify}"]`).click();
    // Another bead ahead, for Forward to go to.
    await page.locator(`main [data-bead-id="${blocked}"]`).click();
    await expectAt(`#/epics?bead=${blocked}`, 'another bead');
    await page.evaluate(() => history.back());
    await expectAt(`#/epics?bead=${specify}`, 'back');
    await drawer(page, specify).getByRole('button', { name: 'Edit', exact: true }).click();
    const title = page.locator('#eb-title');
    const was = await title.inputValue();
    await title.fill(`${was} changed`);
    const here = `#/epics?bead=${specify}`;
    const steps = await page.evaluate(() => ({ index: navigation.currentEntry!.index, length: navigation.entries().length }));
    const held = async (what: string) => {
      await expectHash(page, here, what);
      await expectAsked(what);
      if ((await title.inputValue()) !== `${was} changed`) fail(`${what}: the draft is gone`);
      const now = await page.evaluate(() => navigation.currentEntry!.index);
      if (now !== steps.index) fail(`${what}: refusing moved the history from ${steps.index} to ${now}`);
    };
    // The sheet is modal, so the presses are sent to the controls behind it.
    await page.locator('button[aria-label="Close the bead"]').dispatchEvent('click');
    await until('the question', 5_000, () => dialogs.length || undefined);
    await held('closing');
    await page.locator(`main [data-bead-id="${blocked}"]`).dispatchEvent('click');
    await until('the question', 5_000, () => dialogs.length || undefined);
    await held('another bead');
    await page.evaluate(() => history.back());
    await until('the question', 5_000, () => dialogs.length || undefined);
    await held('back');
    await page.evaluate(() => history.forward());
    await until('the question', 5_000, () => dialogs.length || undefined);
    await held('forward');
    await page.locator('[data-slot="sidebar"] a[href^="#/milestones"]').first().dispatchEvent('click');
    await expectHash(page, `#/milestones?bead=${specify}`, 'a page change');
    await page.locator(`main ${heading('milestones')}`).waitFor({ state: 'attached' });
    if (dialogs.length || (await title.inputValue()) !== `${was} changed`) fail(`a page change asked ${JSON.stringify(dialogs)} or lost the draft`);
    await shot(page, 'draft-other-page');
    // Reload asks through the app's own dialog.
    await app.evaluate(({ dialog }) => {
      const g = globalThis as unknown as { asked: string[] };
      g.asked = [];
      dialog.showMessageBoxSync = ((_w: unknown, o: { message: string }) => (g.asked.push(o.message), 1)) as unknown as typeof dialog.showMessageBoxSync;
    });
    await page.evaluate(() => void setTimeout(() => location.reload(), 0));
    const asked = await until('the reload question', 5_000, async () => {
      const a = await app.evaluate(() => (globalThis as unknown as { asked: string[] }).asked);
      return a.length ? a : undefined;
    });
    await page.waitForTimeout(500);
    if ((await title.inputValue()) !== `${was} changed`) fail('a refused reload lost the draft');
    // Yes leaves.
    answer = true;
    await page.locator('button[aria-label="Close the bead"]').dispatchEvent('click');
    await drawer(page, specify).waitFor({ state: 'detached', timeout: 5_000 });
    await title.waitFor({ state: 'detached', timeout: 5_000 });
    await expectHash(page, '#/milestones', 'closing with yes');
    await expectAsked('closing with yes');
    console.log(`AT-5: closing, another bead, back and forward ask, and No keeps the draft and the history; another page keeps the draft; reload asks "${asked.join()}"`);

    await checkDetails({ app, page, dialogs, answer: (yes) => (answer = yes), epic, build, specify, blocked, milestone, long });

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
  console.log('PASS: the bead drawer on every page');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
