/**
 * End-to-end check (Linux): the bead drawer, the chat and the Edit sheet change size by their edge.
 *
 *   npm run test:resize           (builds the UI first)
 *   node scripts/e2e/resize.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded, and drags each edge, moves it with
 * the keys, reloads, breaks the stored value and shrinks the window. The stand-in for claude says each size its terminal
 * gets, so the check can count them. Set STRAND_E2E_SHOTS to a folder to keep screenshots in the three themes. Needs a
 * display, bd on PATH and git. The sandbox is removed on a pass and kept on a failure.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { EDGES, type Edge } from '../../ui/src/lib/size.ts';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostDir, hostFile } from '../../src/host/paths.ts';
import { ROOT, fail, launchApp, quitApp, run, sandbox, standIn, stopHost, until, windowFit, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };
const SHORT = { width: 1280, height: 500 };

/** What each edge sizes, and the screen side it is measured by. */
const PANE: Record<Edge, string> = { drawer: '.pagecol > .detail', chat: '.chatpane', chatStacked: '.chatpane', edit: '[role="dialog"]' };
const down = (e: Edge) => EDGES[e].axis === 'y';

const edgeOf = (page: Page, e: Edge) => page.locator(`[data-edge="${e}"]`);
const sizeOf = (page: Page, e: Edge) => page.locator(PANE[e]).evaluate((el, y) => Math.round(y ? el.getBoundingClientRect().height : el.getBoundingClientRect().width), down(e));
const valueOf = (page: Page, e: Edge) => edgeOf(page, e).evaluate((el) => ({ now: Number(el.getAttribute('aria-valuenow')), least: Number(el.getAttribute('aria-valuemin')), most: Number(el.getAttribute('aria-valuemax')) }));

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const theme of ['light', 'dark', 'dark contrast']) {
    await page.evaluate((t) => void (document.documentElement.className = t), theme);
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(dir, `${name}-${theme.split(' ').at(-1)}.png`) });
  }
  await page.evaluate(() => void (document.documentElement.className = 'light'));
}

async function resize(page: Page, size: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(size);
  await page.waitForTimeout(300);
}

/** The middle of an edge. */
async function grip(page: Page, e: Edge): Promise<{ x: number; y: number }> {
  const b = (await edgeOf(page, e).boundingBox()) ?? fail(`${e}: the edge is not on screen`);
  return { x: b.x + b.width / 2, y: b.y + Math.min(b.height, 700) / 2 };
}

/** Press on the edge and move it by `by` pixels (up or left makes the pane larger), without letting go. */
async function pull(page: Page, e: Edge, by: number, steps = 12): Promise<void> {
  const g = await grip(page, e);
  await page.mouse.move(g.x, g.y);
  await page.mouse.down();
  await page.mouse.move(down(e) ? g.x : g.x - by, down(e) ? g.y - by : g.y, { steps });
}

async function expectSize(page: Page, e: Edge, want: number, what: string): Promise<void> {
  await until(what, 3_000, async () => (Math.abs((await sizeOf(page, e)) - want) <= 1 ? true : undefined)).catch(async () => fail(`${e}: ${what}: ${await sizeOf(page, e)} px, not ${want}`));
  const v = await valueOf(page, e);
  if (Math.abs(v.now - want) > 1) fail(`${e}: ${what}: the edge says ${v.now}, the pane has ${want}`);
}

/** The app fills the window, the panes are in it, none over another, and nothing but the panes' own parts scrolls. */
async function expectFits(page: Page, what: string): Promise<void> {
  const o = await page.evaluate(() => {
    const at = [...document.querySelectorAll('.pagecol > main, .pagecol > .detail, .chatpane, .approw > .paneedge, .pagecol > .paneedge')].map((el) => ({ n: el.className.split(' ')[0] || el.tagName, r: el.getBoundingClientRect() }));
    const bad = at.filter((a) => a.r.right > innerWidth + 1 || a.r.bottom > innerHeight + 1 || a.r.width < 1 || a.r.height < 1).map((a) => `${a.n} is off the window`);
    at.forEach((a, i) => at.slice(i + 1).forEach((b) => a.r.left < b.r.right - 1 && b.r.left < a.r.right - 1 && a.r.top < b.r.bottom - 1 && b.r.top < a.r.bottom - 1 && bad.push(`${a.n} is over ${b.n}`)));
    for (const el of document.querySelectorAll('.appbody, .appcol, .approw, .pagecol')) if (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1) bad.push(`${el.tagName}.${el.className} overflows`);
    return bad;
  });
  o.push(...(await windowFit(page)));
  if (o.length) fail(`${what}: ${o.join(', ')}`);
}

/** AT-1, AT-2 and AT-4 on one edge. Leaves the normal size. */
async function checkEdge(page: Page, e: Edge, reopen: () => Promise<void>): Promise<void> {
  const normal = await sizeOf(page, e);
  const { least, most } = await valueOf(page, e);
  await expectSize(page, e, normal, 'at first');

  await pull(page, e, -60);
  await expectSize(page, e, normal - 60, 'while dragged');
  if (await page.evaluate(() => getSelection()!.toString())) fail(`${e}: the drag selected text`);
  await page.mouse.up();
  await expectSize(page, e, normal - 60, 'dragged');
  await pull(page, e, 90);
  await page.mouse.up();
  await expectSize(page, e, normal + 30, 'dragged back');
  // Past the end, out of the window, and back.
  await pull(page, e, -3000);
  await expectSize(page, e, least, 'dragged out of the window');
  await page.mouse.up();
  await pull(page, e, 3000);
  await expectSize(page, e, most, 'dragged out at the other side');
  await page.mouse.up();
  await expectSize(page, e, most, 'let go out there');
  await page.mouse.move(640, 300);
  await expectSize(page, e, most, 'after letting go');
  await pull(page, e, -120);
  await page.mouse.up();
  await expectSize(page, e, most - 120, 'dragged from the most');

  // Esc and a drag the system takes away put it back.
  await pull(page, e, -50);
  await page.keyboard.press('Escape');
  await expectSize(page, e, most - 120, 'Esc during a drag');
  await page.mouse.move(400, 400);
  await page.mouse.up();
  await expectSize(page, e, most - 120, 'moved on after Esc');
  if (!(await page.locator(PANE[e]).isVisible())) fail(`${e}: Esc during a drag closed the pane`);
  await pull(page, e, -50);
  await edgeOf(page, e).evaluate((el) => el.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1 })));
  await page.mouse.move(400, 420);
  await expectSize(page, e, most - 120, 'pointercancel');
  await page.mouse.up();

  // Kept after a reload; a double click forgets it.
  await page.reload();
  await reopen();
  await expectSize(page, e, most - 120, 'after a reload');
  const g = await grip(page, e);
  await page.mouse.dblclick(g.x, g.y);
  await expectSize(page, e, normal, 'after a double click');
  await page.reload();
  await reopen();
  await expectSize(page, e, normal, 'a double click, then a reload');
  for (const bad of ['garbage', '-40', '{"a":1}', '0']) {
    await page.evaluate(([k, v]) => localStorage.setItem(k!, v!), [EDGES[e].key, bad]);
    await page.reload();
    await reopen();
    await expectSize(page, e, normal, `with ${bad} stored`);
  }

  // The keys.
  const edge = edgeOf(page, e);
  await edge.focus();
  const [grow, shrink, other] = down(e) ? ['ArrowUp', 'ArrowDown', 'ArrowLeft'] : ['ArrowLeft', 'ArrowRight', 'ArrowUp'];
  await page.keyboard.press(shrink!);
  await expectSize(page, e, normal - 24, shrink!);
  await page.keyboard.press(grow!);
  await page.keyboard.press(grow!);
  await expectSize(page, e, normal + 24, grow!);
  await page.keyboard.press(other!);
  await expectSize(page, e, normal + 24, other!);
  await page.keyboard.press('Home');
  await expectSize(page, e, least, 'Home');
  await page.keyboard.press('End');
  await expectSize(page, e, most, 'End');
  const a = await edge.evaluate((el) => {
    const s = getComputedStyle(el);
    return { focused: el === document.activeElement, ring: s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) >= 2, role: el.getAttribute('role'), way: el.getAttribute('aria-orientation'), name: el.getAttribute('aria-label'), text: el.getAttribute('aria-valuetext'), wide: Math.min(el.clientWidth, el.clientHeight) };
  });
  if (!a.focused || !a.ring || a.role !== 'separator' || a.way !== (down(e) ? 'horizontal' : 'vertical') || !a.name || a.text !== `${most} pixels` || a.wide < 8) fail(`${e}: the edge reads ${JSON.stringify(a)}`);
  await edge.dblclick({ position: down(e) ? undefined : { x: 4, y: 300 } });
  await expectSize(page, e, normal, 'double click after End');
  console.log(`AT-1, AT-2, AT-4 ${e}: ${normal} px, from ${least} to ${most}: drag, out of the window, Esc, pointercancel, reload, double click, bad stored values and keys`);
}

/** Text on a terminal's screen now. */
const screen = (page: Page, within: string) => page.evaluate((w) => [...document.querySelectorAll(`${w} .xterm-rows > div`)].map((d) => d.textContent).join('\n'), within);
const sizesSaid = async (page: Page, within: string) => [...(await screen(page, within)).matchAll(/SIZE-(\d+)x(\d+)/g)].map((m) => `${m[1]}x${m[2]}`);

/** AT-5: many moves, few sizes, and the last one is what the terminal shows. */
async function checkRefit(page: Page, e: Edge, within: string, by: number): Promise<void> {
  const term = page.locator(`${within} .xterm textarea`);
  await term.focus();
  // The changes to the page behind while the edge moves: a drag does not draw it again.
  await page.evaluate(() => {
    const w = window as unknown as { e2eSeen: number; e2eWatch: MutationObserver };
    w.e2eSeen = 0;
    w.e2eWatch = new MutationObserver((m) => void (w.e2eSeen += m.length));
    w.e2eWatch.observe(document.querySelector('.pagecol > main')!, { subtree: true, childList: true, attributes: true, characterData: true });
  });
  const before = (await sizesSaid(page, within)).length;
  await pull(page, e, by, 80);
  const redrawn = await page.evaluate(() => {
    const w = window as unknown as { e2eSeen: number; e2eWatch: MutationObserver };
    w.e2eWatch.disconnect();
    return w.e2eSeen;
  });
  await page.mouse.up();
  await page.waitForTimeout(700);
  const said = (await sizesSaid(page, within)).slice(before);
  // The rows that fit the host, measured on screen.
  const fits = await page.locator(`${within} .termhost`).evaluate((h) => {
    const rows = h.querySelector('.xterm-rows')!;
    const line = rows.firstElementChild!.getBoundingClientRect().height;
    const s = getComputedStyle(h);
    return { rows: rows.childElementCount, room: Math.floor((h.clientHeight - parseFloat(s.paddingTop) - parseFloat(s.paddingBottom)) / line), cut: Math.round(rows.getBoundingClientRect().bottom - h.getBoundingClientRect().bottom) };
  });
  if (!said.length || said.length > 3) fail(`${within}: 80 moves gave the session ${said.length} sizes: ${said.join(', ')}`);
  if (Number(said.at(-1)!.split('x')[1]) !== fits.rows || fits.rows !== fits.room || fits.cut > 0) fail(`${within}: the session has ${said.at(-1)}, the terminal ${fits.rows} rows, ${fits.room} fit, and ${fits.cut} px are cut off`);
  if (!(await term.evaluate((t) => t === document.activeElement))) fail(`${within}: the drag took the focus from the terminal`);
  if (redrawn > 20) fail(`${within}: the drag changed the page behind ${redrawn} times`);
  // Esc in a drag is for the drag, not for claude.
  await pull(page, e, -40);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await page.waitForTimeout(400);
  if ((await screen(page, within)).includes('KEY-1b')) fail(`${within}: Esc during a drag went to the terminal`);
  await page.keyboard.press('z');
  await until('a key in the terminal', 5_000, async () => ((await screen(page, within)).includes('KEY-7a') ? true : undefined));
  console.log(`AT-5 ${within}: 80 moves, ${said.length} size(s) to the session, last ${said.at(-1)}; focus and keys stay in the terminal; the page behind changed ${redrawn} times`);
}

/** The end of a terminal is on screen: its last text and the cursor, no row cut. */
async function expectEnd(page: Page, within: string, what: string): Promise<void> {
  const o = await page.evaluate((w) => {
    const host = document.querySelector(`${w} .termhost`)!.getBoundingClientRect();
    const rows = [...document.querySelectorAll(`${w} .xterm-rows > div`)];
    const cursor = document.querySelector(`${w} .xterm-cursor`)?.getBoundingClientRect();
    return { rows: rows.length, last: rows.map((r) => r.textContent!.trim()).filter(Boolean).at(-1), cut: Math.round(rows.at(-1)!.getBoundingClientRect().bottom - host.bottom), cursor: !!cursor && cursor.bottom <= host.bottom + 1 };
  }, within);
  if (!o.cursor || o.cut > 0) fail(`${what}: the end of the terminal is not in view: ${JSON.stringify(o)}`);
}

/** What a review found. Each runs on its own, and all that fail are named. A session and the chat are live. */
async function checkReview(page: Page, build: string, openChat: () => Promise<void>): Promise<void> {
  const failed: string[] = [];
  const check = async (name: string, fn: () => Promise<string>) => {
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await resize(page, WIDE);
    await page.locator(`section.detail[aria-label^="Bead ${build}:"] .xterm`).waitFor({ timeout: 20_000 });
    await page.waitForTimeout(500);
    try {
      console.log(`${name}: ${await fn()}`);
    } catch (e) {
      failed.push(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      console.log(`not ok ${failed.at(-1)}`);
    }
  };
  const stored = () => page.evaluate(() => [localStorage.getItem('cockpit.drawer.height'), localStorage.getItem('cockpit.detail.drawers')].join(' '));
  const bar = page.locator('.panelbar');
  const press = async (name: string) => {
    await bar.getByRole('button', { name, exact: true }).last().click();
    await page.waitForTimeout(500);
  };

  await check('a drag within the double click time', async () => {
    const normal = await sizeOf(page, 'drawer');
    const g = await grip(page, 'drawer');
    await page.mouse.move(g.x, g.y);
    await page.mouse.down({ clickCount: 1 });
    await page.mouse.up({ clickCount: 1 });
    await page.mouse.down({ clickCount: 2 });
    await page.mouse.move(g.x, g.y - 80, { steps: 6 });
    await page.mouse.up({ clickCount: 2 });
    await page.waitForTimeout(200);
    await expectSize(page, 'drawer', normal + 80, 'a click, then a drag');
    return 'keeps the size it was dragged to';
  });

  await check('a drag that changes nothing', async () => {
    await pull(page, 'drawer', 60);
    await page.mouse.up();
    const [was, chosen] = [await stored(), await sizeOf(page, 'drawer')];
    await resize(page, SHORT);
    await pull(page, 'drawer', 8);
    await page.mouse.up();
    if ((await stored()) !== was) fail(`the store went from ${was} to ${await stored()}`);
    await resize(page, WIDE);
    await expectSize(page, 'drawer', chosen, 'the window back');
    return 'stores nothing';
  });

  await check('focus on an edge that goes or turns', async () => {
    const inPane = (sel: string) => page.evaluate((q) => !!document.activeElement?.closest(q), sel);
    await edgeOf(page, 'drawer').focus();
    await resize(page, { width: 1280, height: 390 });
    if (!(await inPane('.pagecol > .detail'))) fail('the drawer edge went, and the focus is not on the drawer');
    await resize(page, WIDE);
    await openChat();
    await edgeOf(page, 'chat').focus();
    await resize(page, { width: 880, height: 800 });
    if (!(await inPane('[data-edge="chatStacked"]'))) fail('at 880 px the focus is not on the chat\'s edge');
    await resize(page, WIDE);
    if (!(await inPane('[data-edge="chat"]'))) fail('at 1280 px again the focus is not on the chat\'s edge');
    await edgeOf(page, 'drawer').focus();
    await resize(page, { width: 880, height: 800 });
    if (!(await inPane('[data-edge="drawer"]'))) fail('at 880 px the focus is not on the drawer\'s edge');
    return 'goes to its pane, or stays';
  });

  await check('the chat with the sidebar pinned', async () => {
    await openChat();
    await buttonOf(page, 'Expand sidebar').click();
    await page.mouse.move(700, 60);
    const said: string[] = [];
    for (const width of [1280, 1064, 1000, 950, 901]) {
      await resize(page, { width, height: 800 });
      await page.waitForTimeout(300);
      if (!(await edgeOf(page, 'chat').isVisible())) fail(`${width} px: the chat has no edge`);
      const v = await valueOf(page, 'chat');
      said.push(`${width}: ${v.least} to ${v.most}`);
      if (v.most - v.least < 60 || v.most < 355) fail(`${width} px: the chat goes from ${v.least} to ${v.most}`);
      await expectFits(page, `pinned at ${width}`);
    }
    await buttonOf(page, 'Collapse sidebar').click();
    return said.join('; ');
  });

  await check('a finger beside a mouse', async () => {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true });
    await page.waitForTimeout(300);
    const high = (await edgeOf(page, 'drawer').boundingBox())!.height;
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false });
    await cdp.detach();
    if (high < 24) fail(`the edge is ${high} px high`);
    return `the edge is ${high} px high`;
  });

  await check('the end of the terminals', async () => {
    // xterm draws the cursor once the terminal has had the focus.
    await page.locator('.pagecol .xterm textarea').focus();
    await page.waitForTimeout(200);
    await expectEnd(page, '.pagecol', 'at first');
    for (const name of ['Collapse', 'Expand', 'Collapse', 'Expand']) {
      await press(name);
      if (name === 'Expand') await expectEnd(page, '.pagecol', 'the drawer unfolded');
    }
    // The window changes while it is folded.
    await press('Collapse');
    await resize(page, { width: 1100, height: 700 });
    await press('Expand');
    await expectEnd(page, '.pagecol', 'unfolded in another window');
    await resize(page, WIDE);
    for (const key of ['Home', 'End']) {
      await edgeOf(page, 'drawer').focus();
      await page.keyboard.press(key);
      await page.waitForTimeout(500);
      await expectEnd(page, '.pagecol', `the drawer at ${key}`);
    }
    await openChat();
    await page.locator('.chatpane .xterm').waitFor({ timeout: 20_000 });
    await page.waitForTimeout(500);
    await page.locator('.chatpane .xterm textarea').focus();
    await page.waitForTimeout(200);
    await expectEnd(page, '.chatpane', 'the chat');
    await resize(page, NARROW);
    for (let i = 0; i < 2; i++) {
      await press('Expand');
      await buttonOf(page, 'Expand the chat').click();
      await page.waitForTimeout(500);
      await expectEnd(page, '.chatpane', 'narrow, the chat to the front');
    }
    await press('Expand');
    await resize(page, WIDE);
    await page.waitForTimeout(400);
    await expectEnd(page, '.pagecol', 'wide again');
    await expectEnd(page, '.chatpane', 'wide again, the chat');
    // Read back in the scrollback: it stays there.
    await page.locator('.pagecol .termhost').hover();
    await page.mouse.wheel(0, -900);
    await page.waitForTimeout(300);
    const top = (await screen(page, '.pagecol')).split('\n')[0];
    await press('Collapse');
    await press('Expand');
    if ((await screen(page, '.pagecol')).split('\n')[0] !== top) fail('folding moved a terminal that was scrolled back');
    return 'folded and back, at the least and the most, and narrow: the cursor is in view and no row is cut; scrolled back it stays';
  });
  if (failed.length) fail(`${failed.length} failed:\n${failed.join('\n')}`);
}

const buttonOf = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:resize does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  standIn(s);
  let ok = false;
  let launched: Launched | undefined;
  let hostPid: number | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const [build, specify] = [id('build'), id('specify')];
    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    page.on('dialog', (d) => void d.accept().catch(() => undefined));
    await resize(page, WIDE);
    const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
    const bar = page.locator('.panelbar');
    const openBead = async (bead: string) => {
      await page.evaluate((b) => void (location.hash = `#/board?bead=${b}`), bead);
      await page.locator(`section.detail[aria-label^="Bead ${bead}:"] .tabbar`).waitFor({ timeout: 20_000 });
      await page.waitForTimeout(300);
    };
    const chat = page.getByRole('complementary', { name: 'Workspace chat' });
    const openChat = async () => {
      if (await chat.count()) return;
      if ((await page.evaluate(() => innerWidth)) > 767) await button(/^Workspace chat/).first().click();
      else {
        await page.locator('.sessbtn').click();
        await page.getByRole('menuitem', { name: /Workspace chat/ }).click();
      }
      await chat.waitFor({ timeout: 10_000 });
      await page.mouse.move(640, 60);
      await page.waitForTimeout(400);
    };
    const openEdit = async () => {
      await openBead(specify);
      await button('Edit').click();
      await page.locator('#eb-title').waitFor({ timeout: 10_000 });
      await page.waitForTimeout(500);
    };

    // Each edge on its own.
    await openBead(specify);
    await shot(page, 'drawer-normal');
    await checkEdge(page, 'drawer', () => openBead(specify));

    // Over an iframe: the artefact's preview.
    await page.getByRole('tab', { name: 'Artefacts', exact: true }).click();
    await page.locator('.preview-body iframe').waitFor({ timeout: 10_000 });
    const before = await sizeOf(page, 'drawer');
    const frame = (await page.locator('.preview-body iframe').boundingBox())!;
    const g = await grip(page, 'drawer');
    await page.mouse.move(frame.x + 60, g.y);
    await page.mouse.down();
    await page.mouse.move(frame.x + 60, g.y + 170, { steps: 10 });
    await expectSize(page, 'drawer', before - 170, 'dragged over the preview');
    await page.mouse.up();
    await page.mouse.dblclick(g.x, g.y + 170);
    await expectSize(page, 'drawer', before, 'double click after the preview');
    console.log('AT-1: a drag over an artefact preview is not lost');

    // A finger.
    const cdp = await page.context().newCDPSession(page);
    const f = await grip(page, 'drawer');
    const touch = (type: 'touchStart' | 'touchMove' | 'touchEnd', y?: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: f.x, y }] });
    await touch('touchStart', f.y);
    for (let i = 1; i <= 8; i++) await touch('touchMove', f.y + i * 10);
    await touch('touchEnd');
    await expectSize(page, 'drawer', before - 80, 'dragged by a finger');
    await cdp.detach();
    await page.mouse.dblclick(f.x, f.y + 80);
    await expectSize(page, 'drawer', before, 'double click after the finger');
    console.log('AT-1: a finger drags it too');

    await openChat();
    await checkEdge(page, 'chat', openChat);
    await chat.getByRole('button', { name: 'Close the chat panel' }).click();

    await openEdit();
    await shot(page, 'edit-normal');
    await page.locator('#eb-title').fill('A draft');
    await pull(page, 'edit', 200);
    await page.mouse.up();
    if ((await page.locator('#eb-title').inputValue()) !== 'A draft' || !(await page.locator('#eb-title').evaluate((t) => t === document.activeElement))) fail('dragging the sheet lost the draft or the focus');
    // The edge stays while the sheet scrolls.
    const sheet = page.getByRole('dialog');
    await edgeOf(page, 'edit').focus();
    await page.keyboard.press('Home');
    const scrolled = await sheet.evaluate((d) => {
      const body = d.querySelector('[data-form-body]')!;
      body.scrollTop = body.scrollHeight;
      const e = d.querySelector('.paneedge')!.getBoundingClientRect();
      return { by: body.scrollTop, top: e.top - document.querySelector('.appbar')!.getBoundingClientRect().bottom, bottom: innerHeight - e.bottom, sideways: d.scrollWidth - d.clientWidth };
    });
    if (scrolled.by < 50 || Math.abs(scrolled.top) > 1 || Math.abs(scrolled.bottom) > 1 || scrolled.sideways > 0) fail(`the sheet's edge does not stay, or the sheet scrolls sideways: ${JSON.stringify(scrolled)}`);
    await shot(page, 'edit-least');
    // One Esc, with the focus on the edge, asks about the draft.
    await page.keyboard.press('Escape');
    await button('Discard').click();
    await sheet.waitFor({ state: 'detached' });
    await page.evaluate((k) => localStorage.removeItem(k), EDGES.edit.key);
    await openEdit();
    await checkEdge(page, 'edit', openEdit);
    await button('Cancel').click();
    await sheet.waitFor({ state: 'detached' });

    // AT-5: Collapse, Expand and Shrink beside a chosen height.
    const press = async (name: string) => {
      await bar.getByRole('button', { name, exact: true }).click();
      await page.waitForTimeout(150);
    };
    await pull(page, 'drawer', -100);
    await page.mouse.up();
    const chosen = await sizeOf(page, 'drawer');
    await press('Collapse');
    if (await edgeOf(page, 'drawer').count()) fail('a collapsed drawer still has an edge');
    if ((await sizeOf(page, 'drawer')) > 60) fail('Collapse did not fold the drawer');
    await press('Expand');
    await expectSize(page, 'drawer', chosen, 'unfolded');
    await press('Expand');
    const { most } = await valueOf(page, 'drawer');
    await expectSize(page, 'drawer', most, 'Expand');
    await page.reload();
    await openBead(specify);
    await expectSize(page, 'drawer', most, 'Expand, then a reload');
    await press('Shrink');
    await expectSize(page, 'drawer', chosen, 'Shrink');
    // To the top is Expand, and the height before it is not lost.
    await pull(page, 'drawer', 2000);
    await page.mouse.up();
    await press('Shrink');
    await expectSize(page, 'drawer', chosen, 'Shrink after a drag to the top');
    // A drag from expanded chooses a height.
    await press('Expand');
    await pull(page, 'drawer', -70);
    await page.mouse.up();
    await expectSize(page, 'drawer', most - 70, 'dragged while expanded');
    if (!(await bar.getByRole('button', { name: 'Expand', exact: true }).count())) fail('a drag while expanded left the button on Shrink');
    console.log(`AT-5: Collapse and back keeps ${chosen}; Expand gives ${most}, Shrink ${chosen}; a drag to the top is Expand; a drag from there chooses`);

    // AT-3: the window shrinks and grows again.
    await openChat();
    await edgeOf(page, 'chat').focus();
    await page.keyboard.press('End');
    const big = [await sizeOf(page, 'drawer'), await sizeOf(page, 'chat')];
    for (const size of [SHORT, { width: 960, height: 640 }, { width: 905, height: 500 }]) {
      await resize(page, size);
      const what = `${size.width}x${size.height}`;
      await expectFits(page, what);
      const h = await page.evaluate(() => { const m = document.querySelector('.pagecol > main')!.getBoundingClientRect(); return [m.width, m.height].map(Math.round); });
      if (h[0]! < EDGES.chat.rest(size.width - 56) - 1 || h[1]! < 149) fail(`${what}: the page is ${h.join(' by ')} px`);
      console.log(`AT-3 ${what}: page ${h.join('x')}, drawer ${await sizeOf(page, 'drawer')}, chat ${await sizeOf(page, 'chat')}`);
      if (size === SHORT) await shot(page, 'short-most');
    }
    await resize(page, WIDE);
    await expectSize(page, 'drawer', big[0]!, 'the window back');
    await expectSize(page, 'chat', big[1]!, 'the window back');
    for (const key of ['Home', 'End']) {
      for (const e of ['drawer', 'chat'] as const) {
        await edgeOf(page, e).focus();
        await page.keyboard.press(key);
      }
      await page.waitForTimeout(300);
      await expectFits(page, `both at ${key}`);
      await shot(page, key === 'Home' ? 'both-least' : 'both-most');
    }
    // Tab goes from the page to the drawer's edge, then to its bar; F6 from the edge goes on to the next pane.
    await edgeOf(page, 'drawer').focus();
    await page.keyboard.press('Tab');
    if (!(await page.evaluate(() => !!document.activeElement?.closest('.panelbar')))) fail('Tab from the drawer\'s edge does not go to its bar');
    await edgeOf(page, 'drawer').focus();
    await page.keyboard.press('F6');
    if (!(await page.evaluate(() => !!document.activeElement?.closest('.chatpane')))) fail('F6 from the drawer\'s edge does not go to the chat');
    await page.evaluate(() => localStorage.clear());
    await page.reload();

    // AT-5: both terminals.
    await openBead(build);
    await button('Start session').click();
    await until('the bead\'s terminal', 30_000, async () => ((await screen(page, '.pagecol')).includes('LINE-200') ? true : undefined));
    hostPid = readHostFile(hostFile(hostDir(s.configDir, { STRAND_DEV: '1' }, 'linux')))?.pid ?? fail('no host.json after the session started');
    await page.waitForTimeout(600);
    await checkRefit(page, 'drawer', '.pagecol', 100);
    await openChat();
    await chat.getByRole('button', { name: 'Start chat', exact: true }).click();
    await until('the chat\'s terminal', 30_000, async () => ((await screen(page, '.chatpane')).includes('LINE-200') ? true : undefined));
    await page.waitForTimeout(600);
    await checkRefit(page, 'chat', '.chatpane', 90);
    await shot(page, 'terminals');

    // A narrow window: the chat is under the page, and one of the two is its bar.
    await resize(page, NARROW);
    await expectFits(page, 'narrow, the chat in front');
    if ((await edgeOf(page, 'drawer').count()) || (await edgeOf(page, 'chat').count())) fail('narrow: an edge that moves nothing shows');
    const first = await sizeOf(page, 'chatStacked');
    await pull(page, 'chatStacked', -70);
    await page.mouse.up();
    await expectSize(page, 'chatStacked', first - 70, 'narrow, dragged');
    await shot(page, 'narrow-chat');
    await bar.getByRole('button', { name: 'Expand', exact: true }).click();
    await page.waitForTimeout(300);
    if (await edgeOf(page, 'chatStacked').count()) fail('narrow: the folded chat still has an edge');
    await expectSize(page, 'drawer', first - 70, 'narrow, the drawer has the same height');
    await edgeOf(page, 'drawer').focus();
    await page.keyboard.press('End');
    await page.waitForTimeout(300);
    await expectFits(page, 'narrow, the drawer at its most');
    await shot(page, 'narrow-drawer-most');
    await resize(page, { width: 640, height: 500 });
    await expectFits(page, 'narrow and short');
    await shot(page, 'narrow-short');
    // Too short for a choice: the edge goes.
    await resize(page, { width: 1280, height: 390 });
    if (await edgeOf(page, 'drawer').isVisible()) fail('an edge that cannot move shows');
    await expectFits(page, 'too short to choose');
    await resize(page, WIDE);
    if (!(await edgeOf(page, 'drawer').isVisible())) fail('the edge did not come back');
    console.log('AT-3: in a narrow window the pane in front has the edge, at one height; an edge that cannot move is gone');

    await checkReview(page, build, openChat);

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
  console.log('PASS: the drawer, the chat and the Edit sheet change size');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
