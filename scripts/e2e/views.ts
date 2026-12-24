/**
 * End-to-end check (Linux): the app's pages are Board, Epics and Milestones, with Settings, and it opens on the Board.
 *
 *   npm run test:views           (builds the UI first)
 *   node scripts/e2e/views.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded. Two pages were removed, and an old
 * address, reload or menu command can still name them: each opens the Board. It also looks for what those pages
 * showed: beads to approve, the pull request of a bead in review, live sessions and the work in progress limits. Set
 * STRAND_E2E_SHOTS to a folder to keep screenshots, light and dark, wide and narrow. Needs a display, bd on PATH and
 * git. The sandbox is removed on a pass and kept on a failure.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { ROOT, api, expectWindowFit, fail, launchApp, quitApp, run, sandbox, stopHost, until, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };
const VIEWS = ['Board', 'Epics', 'Milestones'];
/** The addresses of the pages that were removed. */
const OLD = ['brief', 'review'];

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((dark) => void document.documentElement.classList.toggle('dark', dark), theme === 'dark');
    await page.waitForTimeout(300);
    await page.screenshot({ path: path.join(dir, `${name}-${theme}.png`) });
  }
  await page.evaluate(() => void document.documentElement.classList.remove('dark'));
}

const hash = (page: Page) => page.evaluate(() => location.hash);
const same = (what: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:views does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  let ok = false;
  let launched: Launched | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const [build, verify, review, closed] = [id('build'), id('verify'), id('review'), id('chore')];
    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page, origin } = launched;
    await page.setViewportSize(WIDE);
    const broke: string[] = [];
    page.on('pageerror', (e) => void broke.push(e.message));

    const sidebar = page.locator('[data-slot="sidebar"]');
    /** The page on screen, by its own label and by the sidebar's mark, and the bead in the drawer. */
    const shows = async (what: string, view: string, bead?: string) => {
      await page.locator(`main section[aria-label="${view}"]:not([aria-busy="true"])`).waitFor({ timeout: 20_000 }).catch(async () => fail(`${what}: ${view} is not on screen, at ${await hash(page)}`));
      same(`${what}: the page marked in the sidebar`, await sidebar.locator('a[aria-current="page"]').allTextContents(), [view]);
      if (bead) await page.locator(`section.detail[aria-label^="Bead ${bead}:"] .panelbar`).waitFor({ timeout: 20_000 }).catch(() => fail(`${what}: ${bead} is not open`));
      else await page.locator('.pagecol > .detail:not(.empty)').waitFor({ state: 'detached', timeout: 5_000 }).catch(() => fail(`${what}: a bead is open`));
    };
    const go = (h: string) => page.evaluate((x) => void (location.hash = x), h);
    const at = (want: string, what: string) => until(`${what}: ${want}`, 10_000, async () => ((await hash(page)) === want ? true : undefined));

    // AT-3: the first run. The stand-in claude is an old version, so the app opens on Setup.
    await at('#/settings/tools', 'a first run');
    await page.getByRole('button', { name: 'Skip for now' }).click();
    await at('#/board', 'after Skip for now');
    await shows('after Skip for now', 'Board');
    await page.goto(`${origin}/`);
    await shows('the next start', 'Board');
    same('the address of a start', await hash(page), '');
    // With every tool there: the button of Setup, then a start with nothing skipped.
    const setup = JSON.parse((await api(page, '/api/setup')).text) as object;
    await page.route('**/api/setup', (r) => r.fulfill({ json: { ...setup, ready: true } }));
    await go('#/settings/tools');
    await page.getByRole('button', { name: 'Go to the Board' }).click();
    await shows('Go to the Board', 'Board');
    await page.evaluate(() => sessionStorage.clear());
    await page.goto(`${origin}/`);
    await shows('a start with every tool', 'Board');
    await page.unroute('**/api/setup');
    // A reload on a page that was asked for stays there, though Setup is still needed.
    await go('#/board');
    await page.reload();
    await shows('a reload on the Board', 'Board');
    await page.waitForTimeout(1500);
    same('a reload on the Board', await hash(page), '#/board');
    console.log('AT-3: the app opens on the Board: after Setup is skipped, after it is done, and at every other start');

    // AT-1: the sidebar, the Go menu and the keys.
    same('the sidebar', await sidebar.locator('a').allTextContents(), [...VIEWS, 'Settings']);
    await page.getByRole('menuitem', { name: 'Go', exact: true }).click();
    const items = (await page.getByRole('menu').getByRole('menuitem').allTextContents()).map((x) => x.trim());
    same('the Go menu', items.slice(0, 4), [...VIEWS.map((v, i) => `${v}Ctrl+${i + 1}`), 'Sessions…Ctrl+Shift+E']);
    await shot(page, 'menu-go');
    await page.keyboard.press('Escape');
    for (const [i, view] of [...VIEWS.entries()].reverse()) {
      await page.keyboard.press(`Control+${i + 1}`);
      await at(`#/${view.toLowerCase()}`, `Ctrl+${i + 1}`);
      if (view !== 'Milestones') await shows(`Ctrl+${i + 1}`, view);
    }
    for (const key of ['4', '5']) {
      await page.keyboard.press(`Control+${key}`);
      await page.waitForTimeout(300);
      same(`Ctrl+${key}`, await hash(page), '#/board');
    }
    // A menu command of an older version, as main would send it.
    await go('#/epics');
    await shows('Epics', 'Epics');
    const send = (command: string) => app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0]!.webContents.send('strand:menu', c), command);
    for (const old of OLD) await send(`go:${old}`);
    await page.waitForTimeout(500);
    await shows('an old menu command', 'Epics');
    await send('go:board');
    await shows('go:board', 'Board');
    for (const old of OLD) same(`GET /api/${old}`, (await api(page, `/api/${old}`)).status, 404);
    console.log(`AT-1: the sidebar and the Go menu have ${VIEWS.join(', ')} on Ctrl+1 to Ctrl+3; an old menu command does nothing`);

    // AT-3: an old address, with and without a bead, also after a reload, and with Back and Forward over it.
    for (const old of OLD) {
      await go('#/epics');
      await shows('Epics', 'Epics');
      await go(`#/${old}`);
      await shows(`#/${old}`, 'Board');
      await go(`#/${old}?bead=${verify}`);
      await shows(`#/${old} with a bead`, 'Board', verify);
      await page.reload();
      await shows(`#/${old} with a bead, reloaded`, 'Board', verify);
      await go('#/milestones');
      await page.locator('.pagecol > .detail').waitFor({ state: 'detached' });
      const steps: [string, () => Promise<unknown>, string, string, string?][] = [
        ['back', () => page.evaluate(() => history.back()), `#/${old}?bead=${verify}`, 'Board', verify],
        ['back', () => page.evaluate(() => history.back()), `#/${old}`, 'Board'],
        ['back', () => page.evaluate(() => history.back()), '#/epics', 'Epics'],
        ['forward', () => page.evaluate(() => history.forward()), `#/${old}`, 'Board'],
        ['forward', () => page.evaluate(() => history.forward()), `#/${old}?bead=${verify}`, 'Board', verify],
      ];
      for (const [what, step, address, view, bead] of steps) {
        await step();
        await at(address, what);
        await shows(`${what} to ${address}`, view, bead);
      }
      await page.getByRole('button', { name: 'Close the bead' }).click();
      await at('#/board', `closing the bead of #/${old}`);
    }
    console.log('AT-3: #/brief and #/review open the Board with their bead; Back and Forward go over them');

    // AT-4: beads to approve, and the bead in review with its pull request.
    const toApprove = (JSON.parse((await api(page, '/api/board')).text) as { cards: { awaitingApproval: boolean }[] }).cards.filter((c) => c.awaitingApproval).length;
    if (!toApprove) fail('no bead waits for approval, so the check proves nothing');
    await sidebar.getByRole('button', { name: 'Expand sidebar' }).click();
    await page.mouse.move(700, 700);
    const badge = sidebar.locator('[data-slot="sidebar-menu-badge"]').filter({ visible: true });
    same('the count on the Board item', [await badge.textContent(), await badge.getAttribute('title')], [String(toApprove), `${toApprove} to approve`]);
    await shot(page, 'board-sidebar');
    await sidebar.getByRole('button', { name: 'Collapse sidebar' }).click();
    await page.mouse.move(700, 700);
    const column = (label: string) => page.locator('.board .col').filter({ has: page.locator('h3', { hasText: label }) });
    const card = column('Review').locator(`[data-bead-id="${review}"]`);
    await card.getByText('CI unknown').waitFor();
    // The demo has no forge, so its PR has no address: plain text.
    await column('Review').getByText('demo/orders-service#12', { exact: true }).waitFor();
    if (await column('Review').getByRole('button').count()) fail('a pull request with no address is a button');
    const url = 'https://github.com/demo/orders-service/pull/12';
    await page.route('**/api/board', async (r) => {
      const board = (await (await r.fetch()).json()) as { cards: { id: string; pr?: object; ciUnknown: boolean }[] };
      await r.fulfill({ json: { ...board, cards: board.cards.map((c) => (c.id === review ? { ...c, ciUnknown: false, pr: { ...c.pr, url } } : c)) } });
    });
    await page.route(`**/api/beads/${review}`, async (r) => {
      const bead = (await (await r.fetch()).json()) as { pr?: object };
      await r.fulfill({ json: { ...bead, pr: { ...bead.pr, url } } });
    });
    const asked: unknown[] = [];
    await page.route('**/api/open', (r) => (asked.push(r.request().postDataJSON()), r.fulfill({ json: { ok: true } })));
    await page.reload();
    const pr = column('Review').getByRole('button', { name: 'PR #12 of demo/orders-service' });
    await pr.click();
    await until('the pull request to open', 5_000, () => asked.length || undefined);
    same('what the PR button opens', asked, [{ url }]);
    if (await card.getByText('CI unknown').count()) fail('CI is known and the card says it is not');
    await shows('after the PR button', 'Board');
    await page.mouse.move(700, 700);
    await pr.hover();
    await page.getByRole('tooltip', { name: 'Open demo/orders-service#12' }).waitFor({ timeout: 5_000 });
    await page.mouse.move(700, 700);
    // By milestone the same cards are in lanes.
    await page.getByRole('checkbox', { name: 'Group by milestone' }).click();
    await page.getByRole('button', { name: 'PR #12 of demo/orders-service' }).waitFor();
    await page.getByRole('checkbox', { name: 'Group by milestone' }).click();
    console.log(`AT-4: Board counts ${toApprove} to approve; ${review} is in Review with its CI state and a button that opens its pull request`);

    // AT-5: the limits in the column heads, and sessions as lights on the cards and in the Sessions menu.
    for (const c of ['Build', 'Review']) await column(c).getByLabel('WIP 1 of 3', { exact: true }).waitFor();
    const put = await api(page, '/api/settings', { method: 'PUT', body: { 'wip.review': 1 } });
    if (put.status !== 200) fail(`setting the limit answered ${put.status}: ${put.text}`);
    await page.reload();
    await column('Review').getByLabel('WIP 1 of 1, at the limit', { exact: true }).waitFor();
    // The demo's session on this bead is one the app did not start.
    await column('Build').locator(`[data-bead-id="${build}"]`).getByRole('img', { name: 'Claude session live', exact: true }).waitFor();
    // A session can outlive its bead: a closed bead with one is not hidden, and the counts are of all of them.
    const done = column('Done').locator('[data-bead-id]');
    const children = page.locator(`main tr[data-bead-id="${closed}"], main tr:has-text("${closed}")`);
    const epicCounts = async () => ((await page.locator('main').innerText()).match(/\d+\/\d+ closed/) ?? fail('Epics shows no count'))[0];
    if (await done.count()) fail('Hide closed is on and Done shows a card');
    await go('#/epics');
    await shows('Epics', 'Epics');
    const counts = await epicCounts();
    if (await children.count()) fail('Hide closed is on and Epics shows a closed child');
    const entry = path.join(s.ws, 'tracker', '.strand', 'sessions', 'demo-outlives.json');
    writeFileSync(entry, JSON.stringify({ sessionId: 'demo-outlives', beadId: closed, startedAt: new Date().toISOString() }));
    // The server keeps what it read for 15 s, and the page asks again on its own.
    await children.first().waitFor({ timeout: 60_000 });
    same('the count of closed children', await epicCounts(), counts);
    await go('#/board');
    await shows('the Board', 'Board');
    await column('Done').locator(`[data-bead-id="${closed}"]`).getByRole('img', { name: 'Claude session live', exact: true }).waitFor();
    same('the cards in Done', await done.count(), 1);
    // It is the demo's only closed bead, so nothing is hidden and the head has no "of".
    if (/\d of \d/.test(await column('Done').innerText())) fail(`Done says it hides a card: ${await column('Done').innerText()}`);
    await page.setViewportSize(WIDE);
    await shot(page, 'board-wide');
    await page.setViewportSize(NARROW);
    await expectWindowFit(page, 'the Board at 640 px');
    await column('Review').scrollIntoViewIfNeeded();
    await shot(page, 'board-narrow');
    // The drawer's bar has the longest pull request button.
    await go(`#/board?bead=${review}`);
    await page.locator(`section.detail[aria-label^="Bead ${review}:"] .panelbar`).waitFor({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Open PR demo/orders-service#12' }).waitFor();
    await expectWindowFit(page, 'the bead in review at 640 px');
    const over = await page.getByRole('button', { name: 'Close the bead' }).evaluate((el) => el.getBoundingClientRect().right - innerWidth);
    if (over > 0) fail(`at 640 px Close is ${over} px out of the window`);
    await shot(page, 'review-bead-narrow');
    await page.setViewportSize(WIDE);
    await go(`#/board?bead=${verify}`);
    await shows('the bead in Verify', 'Board', verify);
    await page.getByRole('button', { name: 'Start session', exact: true }).click();
    await column('Verify').locator(`[data-bead-id="${verify}"]`).getByRole('img', { name: 'Claude session live, terminal open here' }).waitFor({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Sessions (1)' }).click();
    await page.getByRole('menuitem', { name: new RegExp(verify.replaceAll('.', '\\.')) }).waitFor();
    await shot(page, 'menu-sessions');
    await page.keyboard.press('Escape');
    console.log('AT-5: Build and Review show their limits and say when they are reached; live sessions show as lights and in the Sessions menu');

    if (broke.length) fail(`the page threw: ${broke.join('; ')}`);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await quitApp(app);
    launched = undefined;
    ok = true;
  } catch (e) {
    await launched?.page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => undefined);
    await launched?.page.screenshot({ path: path.join(s.box, 'failure.png') }).catch(() => undefined);
    throw e;
  } finally {
    if (launched) await quitApp(launched.app).catch(() => launched?.app.process().kill('SIGKILL'));
    await stopHost(s);
    if (ok) rmSync(s.box, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else console.error(`sandbox kept for inspection: ${s.box}`);
  }
  console.log('PASS: the pages that are left, and what the removed ones showed');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
