/**
 * End-to-end check (Linux): the scroll bars of the desktop app (ADR 0055).
 *
 *   npm run test:scroll           (builds the UI first)
 *   node scripts/e2e/scroll.ts    (with dist/ui already built)
 *
 * Opens every place that scrolls in a sandbox: the pages, the drawer, a chat, a diff, a terminal, a form, a sheet, lists
 * in dialogs, a menu. Each has the same slim bar in every theme and in forced colours, read from the pixels: the thumb
 * shows at rest, more in use, and there is no track. A bar that comes moves nothing. A drag, a press beside the thumb,
 * the wheel, a finger and the keys all scroll. Set STRAND_E2E_SHOTS to a folder to keep screenshots. Needs a display,
 * bd on PATH and git. The sandbox is removed on a pass and kept on a failure.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { ROOT, api, expectWindowFit, fail, launchApp, quitApp, run, sandbox, standIn, stopHost, until, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const BAR = 10;
/** Where the pointer is on nothing that scrolls. */
const REST = [330, 20] as const;
/** The open tab of the details. */
const TAB_BODY = '.left .dbody[data-state="active"]';
/** The class on the page for each look, and the least contrast of a thumb at rest and in use. A field in High contrast is grey, not black. */
const LOOKS = { light: ['', 1.6, 3], dark: ['dark', 1.6, 3], contrast: ['dark contrast', 4.5, 7], forced: ['dark', 7, 7] } as const;
type Look = keyof typeof LOOKS;
/** Thumbs that lie over the content, drawn by the terminal and by shadcn's scroll area. */
const DRAWN = '.termhost .scrollbar.vertical > .slider, [data-slot="scroll-area-thumb"]';

const top = (l: Locator) => l.evaluate((el) => Math.round(el.scrollTop));

async function look(page: Page, to: Look): Promise<void> {
  await page.emulateMedia({ forcedColors: to === 'forced' ? 'active' : 'none' });
  await page.evaluate((c) => void (document.documentElement.className = c), LOOKS[to][0]);
  await page.waitForTimeout(250);
}

type Bar = { what: string; way: 'down' | 'across'; thick: number; x: number; y: number; length: number; thumb: number; at: number; free: number; focused: boolean };

/** Every bar on screen with something to scroll, in shadow roots too: how thick it is, and where its thumb is along it. */
const bars = (page: Page) =>
  page.evaluate((drawn) => {
    const out: Omit<Bar, 'free'>[] = [];
    const seen = (x: number, y: number, el: Element) => {
      let on = document.elementFromPoint(x, y);
      while (on?.shadowRoot) {
        const next = on.shadowRoot.elementFromPoint(x, y);
        if (!next || next === on) break;
        on = next;
      }
      // Behind an open menu the pointer is on the document alone.
      return !!on && on !== document.documentElement && (el.contains(on) || on.contains(el));
    };
    const walk = (root: Document | ShadowRoot) => {
      for (const el of root.querySelectorAll<HTMLElement>('*')) {
        if (el.shadowRoot) walk(el.shadowRoot);
        // The terminal has an empty one of these under its own, and a scroll area hides this one for its own.
        if (el.matches('.xterm-viewport, [data-slot="scroll-area-viewport"]') || !el.checkVisibility()) continue;
        const what = [el.tagName.toLowerCase(), el.dataset.slot, el.hasAttribute('data-code') ? 'code' : '', String(el.className).split(' ').find((c) => /^(board|dbody|left|pbody|sessiontab|difftab)$/.test(c))].filter(Boolean).join('.');
        const [c, r] = [getComputedStyle(el), el.getBoundingClientRect()];
        const [left, up, right, down] = [c.borderLeftWidth, c.borderTopWidth, c.borderRightWidth, c.borderBottomWidth].map(parseFloat) as [number, number, number, number];
        const along = (length: number, all: number, by: number) => {
          const thumb = Math.max(32, (length * length) / all);
          return { length, thumb, at: ((length - thumb) * by) / (all - length) };
        };
        if (/auto|scroll/.test(c.overflowY) && el.scrollHeight > el.clientHeight + 1) {
          const b = { what, focused: el.matches(':focus-visible'), way: 'down' as const, thick: el.offsetWidth - el.clientWidth - left - right, x: r.right - right - 5, y: r.top + up, ...along(el.clientHeight, el.scrollHeight, el.scrollTop) };
          if (seen(b.x, b.y + b.at + b.thumb / 2, el)) out.push(b);
        }
        if (/auto|scroll/.test(c.overflowX) && el.scrollWidth > el.clientWidth + 1) {
          const b = { what, focused: el.matches(':focus-visible'), way: 'across' as const, thick: el.offsetHeight - el.clientHeight - up - down, x: r.left + left, y: r.bottom - down - 5, ...along(el.clientWidth, el.scrollWidth, el.scrollLeft) };
          if (seen(b.x + b.at + b.thumb / 2, b.y, el)) out.push(b);
        }
      }
    };
    walk(document);
    for (const el of document.querySelectorAll<HTMLElement>(drawn)) {
      const [r, track] = [el.getBoundingClientRect(), el.parentElement!.getBoundingClientRect()];
      const c = getComputedStyle(el);
      const thick = r.width - parseFloat(c.borderLeftWidth) - parseFloat(c.borderRightWidth) + 4;
      if (r.height && r.height < track.height && seen(r.left + r.width / 2, r.top + r.height / 2, el)) out.push({ what: el.className.includes('slider') ? 'terminal' : 'scroll area', focused: false, way: 'down', thick, x: r.left + r.width / 2, y: track.top, length: track.height, thumb: r.height, at: r.top - track.top });
    }
    // Where in the bar there is no thumb: the longer rest of it that is in the window.
    return out.map((b): Bar => {
      const end = Math.min(b.length, b.way === 'down' ? innerHeight - b.y : innerWidth - b.x);
      return { ...b, free: b.at > end - b.at - b.thumb ? b.at / 2 : (b.at + b.thumb + end) / 2 };
    });
  }, DRAWN);

/** The contrast in a picture of the thumb's middle with the bar beside it, and whether that is the colour next to the bar: no track. */
const picture = async (page: Page) => (await page.screenshot()).toString('base64');
async function pixels(page: Page, b: Bar, png: string): Promise<{ ratio: number; plain: boolean }> {
  return page.evaluate(async ({ png, b }) => {
    const img = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))]));
    const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d')!;
    ctx.drawImage(img, 0, 0);
    const pick = (along: number, off = 0) => {
      const [x, y] = b.way === 'down' ? [b.x + off, b.y + along] : [b.x + along, b.y + off];
      return [...ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data.slice(0, 3)];
    };
    const light = (c: number[]) => {
      const [r, g, bl] = c.map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)) as [number, number, number];
      return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
    };
    const [thumb, rest] = [pick(b.at + b.thumb / 2), pick(b.free)];
    const [hi, lo] = [light(thumb), light(rest)].sort((x, y) => y - x) as [number, number];
    return { ratio: (hi + 0.05) / (lo + 0.05), plain: [-4, -2, 2, 3].every((o) => pick(b.free, o).every((v, i) => Math.abs(v - rest[i]!) < 3)) };
  }, { png, b });
}

let looked = 0;
/** Everything on screen that scrolls, in every look. `want` names what has to be there. */
async function same(page: Page, name: string, want: string[]): Promise<void> {
  await page.mouse.move(...REST);
  await page.waitForTimeout(900); // a scroll before this is over
  for (const to of Object.keys(LOOKS) as Look[]) {
    await look(page, to);
    const all = await bars(page);
    for (const w of want) if (!all.some((b) => b.what === w || `${b.what} ${b.way}` === w)) fail(`${name}: no bar of ${w}: ${all.map((b) => `${b.what} ${b.way}`).join(', ')}`);
    const [, rest, use] = LOOKS[to];
    const quietly = await picture(page);
    for (const b of all) {
      const where = `${name}, ${to}: ${b.what} ${b.way}`;
      if (Math.abs(b.thick - BAR) > 0.5) fail(`${where} is ${b.thick} px`);
      const quiet = await pixels(page, b, quietly);
      if (quiet.ratio < rest || !quiet.plain) fail(`${where} at rest: ${JSON.stringify(quiet)}`);
      // The pointer on the scroller, not on the thumb. One with the focus, as an open menu, is in use as it is.
      await page.mouse.move(...((b.way === 'down' ? [b.x - 12, b.y + b.free] : [b.x + b.free, b.y - 12]) as [number, number]));
      await page.waitForTimeout(120);
      const used = await pixels(page, b, await picture(page));
      if (used.ratio < use || (to !== 'forced' && !b.focused && used.ratio <= quiet.ratio)) fail(`${where} in use: ${used.ratio.toFixed(2)}, at rest ${quiet.ratio.toFixed(2)}`);
      looked++;
    }
    await page.mouse.move(...REST);
    await shot(page, `${name}-${to}`);
  }
  await look(page, 'light');
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
}

/** AT-3: what is in each of these stays where it is, and as wide, when it gets more than it can show. */
async function still(page: Page, name: string, selectors: string[]): Promise<void> {
  for (const sel of selectors) {
    const moved = await page.locator(sel).first().evaluate((el: HTMLElement) => {
      // What is there is hidden, so the bar goes. Then a short part shows where things are, and a tall one brings the bar.
      if (el instanceof HTMLTextAreaElement) {
        const was = el.value;
        el.value = '';
        const [short, bar] = [[el.clientWidth], el.scrollHeight > el.clientHeight];
        el.value = 'line\n'.repeat(100);
        const out = { short, long: [el.clientWidth], ok: !bar && el.scrollHeight > el.clientHeight };
        el.value = was;
        return out;
      }
      const style = document.head.appendChild(document.createElement('style'));
      const part = el.appendChild(document.createElement('div'));
      el.toggleAttribute('data-still', true);
      style.textContent = '[data-still] > :not(:last-child) { display: none !important } [data-still] > :last-child { flex: none; height: 9px }';
      const at = () => (({ left, width }) => [el.clientWidth, left, width])(part.getBoundingClientRect());
      const [short, bar] = [at(), el.scrollHeight > el.clientHeight + 1];
      part.style.height = '5000px';
      const out = { short, long: at(), ok: !bar && el.scrollHeight > el.clientHeight + 1 };
      part.remove();
      style.remove();
      el.removeAttribute('data-still');
      return out;
    });
    if (!moved.ok) fail(`${name}: ${sel} did not go from no bar to one: ${JSON.stringify(moved)}`);
    if (moved.short.some((v, i) => Math.abs(v - moved.long[i]!) > 0.5)) fail(`${name}: the bar of ${sel} moves what is in it from ${moved.short} to ${moved.long}`);
  }
}

const find = (page: Page, what: string, way: Bar['way'] = 'down') => until(`the bar of ${what}`, 5_000, async () => (await bars(page)).find((b) => b.what === what && b.way === way));

/** AT-4, AT-5: the pointer on the bar: the thumb is taken at the very edge of the bar, and a press beside it moves a page. */
async function drag(page: Page, what: string, sel: string): Promise<void> {
  const l = page.locator(sel).first();
  await l.evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(100);
  const b = await find(page, what);
  const [x, y] = [b.x + 4, b.y + b.at + b.thumb / 2];
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x - 60, y + (b.length - b.thumb) / 2, { steps: 5 });
  await page.waitForTimeout(200);
  const [half, most] = [await top(l), await l.evaluate((el) => el.scrollHeight - el.clientHeight)];
  await page.mouse.up();
  if (Math.abs(half - most / 2) > most * 0.06) fail(`${what}: dragged half way it is at ${half} of ${most}`);
  await l.evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(100);
  await page.mouse.click(b.x, b.y + b.length - 4);
  await until(`${what} to move on a press beside the thumb`, 3_000, async () => ((await top(l)) > 0 ? true : undefined));
  await l.evaluate((el) => (el.scrollTop = 0));
}

/** AT-5: the wheel, a finger and the keys. */
async function moves(page: Page, what: string, sel: string): Promise<void> {
  const l = page.locator(sel).first();
  const box = (await l.boundingBox())!;
  const [x, y] = [box.x + box.width / 2, box.y + Math.min(box.height, WIDE.height - box.y) / 2];
  const from = async (how: string, act: () => Promise<unknown>) => {
    await l.evaluate((el) => (el.scrollTop = 0));
    await page.waitForTimeout(80);
    await act();
    await until(`${what} to scroll with ${how}`, 4_000, async () => ((await top(l)) > 0 ? true : undefined));
  };
  await page.mouse.move(x, y);
  await from('the wheel', () => page.mouse.wheel(0, 120));
  const cdp = await page.context().newCDPSession(page);
  await from('a finger', async () => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
    for (let i = 1; i <= 8; i++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - i * 12 }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  });
  await cdp.detach();
  await page.mouse.move(...REST);
  for (const key of ['ArrowDown', 'PageDown', 'End']) await from(key, async () => (await l.focus(), page.keyboard.press(key)));
  // While it moves its bar is strong, with the pointer elsewhere; a moment later it rests.
  await l.evaluate((el) => (el.scrollTop = 0));
  await page.waitForTimeout(1000);
  if (await l.evaluate((el) => el.hasAttribute('data-scrolling'))) fail(`${what} is marked as moving when it rests`);
  await page.keyboard.press('PageDown');
  await until(`${what} to be marked while it moves`, 2_000, async () => ((await l.evaluate((el) => el.hasAttribute('data-scrolling'))) ? true : undefined));
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:scroll does)');
  const s = sandbox();
  standIn(s);
  let launched: Launched | undefined;
  let ok = false;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const git = (cwd: string, ...args: string[]) => run('git', args, s.env, cwd);
    // A branch with long lines, and enough repos to scroll their list.
    const repo = path.join(s.ws, 'long-lines');
    mkdirSync(repo);
    await git(repo, 'init', '-q', '-b', 'main');
    const lines = (n: number, end: string) => Array.from({ length: n }, (_, i) => `export const value${i} = ${i};${end}`).join('\n') + '\n';
    writeFileSync(path.join(repo, 'a.ts'), lines(6, ''));
    await git(repo, 'add', 'a.ts');
    await git(repo, 'commit', '-q', '-m', 'first');
    await git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    await git(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    await git(repo, 'checkout', '-q', '-b', 'demo/long');
    writeFileSync(path.join(repo, 'a.ts'), lines(6, ` // ${'a long comment '.repeat(20)}`));
    writeFileSync(path.join(repo, 'b.ts'), lines(80, ''));
    await git(repo, 'add', 'a.ts', 'b.ts');
    await git(repo, 'commit', '-q', '-m', 'second');
    for (let i = 0; i < 14; i++) {
      mkdirSync(path.join(s.ws, `service-${i}`));
      await git(path.join(s.ws, `service-${i}`), 'init', '-q');
    }
    launched = await launchApp(createRequire(import.meta.url)('electron') as unknown as string, s.env, [ROOT]);
    const { page } = launched;
    page.on('pageerror', (e) => console.log(`page error: ${e.message}`));
    await page.setViewportSize(WIDE);
    const made = async (body: unknown) => {
      const r = await api(page, '/api/beads', { method: 'POST', body });
      if (r.status >= 300) fail(`a new bead answered ${r.status}: ${r.text}`);
      return (JSON.parse(r.text) as { id: string }).id;
    };
    const criteria = Array.from({ length: 30 }, (_, i) => `- [ ] AT-${i + 1} The file has every order the filter shows (check: node test/orders.test.ts)`).join('\n');
    const bead = await made({ title: 'Export orders', type: 'task', priority: 2, parent: id('epic'), description: 'A long story. '.repeat(400), acceptance: criteria });
    const epic = await made({ title: 'Exports', type: 'epic', priority: 2, description: 'As a buyer, I want exports, so that I can read them.' });
    for (let i = 0; i < 22; i++) await made({ title: i === 3 ? 'WIDE '.repeat(12).trim() : `Order export number ${i}`, type: 'task', priority: 2, parent: epic, description: 'Short.' });
    const milestone = await made({ type: 'milestone', title: 'MVP' });
    const bd = (...args: string[]) => run('bd', args, s.env, path.join(s.ws, 'tracker'));
    const changed = (JSON.parse(await bd('create', '--title=Long lines', '-t', 'task', '-l', 'repo:long-lines,branch:demo/long', '--json')) as { id: string }).id;
    const go = async (hash: string) => {
      await page.evaluate((h) => void (location.hash = h), hash);
      if (hash.includes('bead=')) await page.locator(`section[aria-label^="Bead ${hash.split('bead=')[1]}:"] .tabbar`).waitFor({ timeout: 20_000 });
      await page.waitForTimeout(400);
    };
    const tab = (name: string) => page.getByRole('tab', { name, exact: true }).click();
    const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });

    // The pages.
    await go('#/board');
    await until('the cards', 20_000, async () => ((await page.locator('.board [data-bead-id]').count()) > 20 ? true : undefined));
    await same(page, 'board', ['section.board down']);
    await still(page, 'board', ['.board']);
    await drag(page, 'section.board', '.board');
    await moves(page, 'the board', '.board');
    await go(`#/epics/${epic}`);
    await page.locator('main table').waitFor();
    await same(page, 'epics', ['main down']);
    await go('#/settings/tools');
    await page.getByLabel('GitHub CLI path').waitFor();
    await still(page, 'settings', ['main']);
    await drag(page, 'main', 'main');
    await moves(page, 'the page', 'main');
    await expectWindowFit(page, 'settings');

    // The drawer beside the board, and a chat with its terminal.
    await go(`#/board?bead=${bead}`);
    await tab('Criteria');
    await button(/^Workspace chat/).first().click();
    await button('Start chat').click();
    await until('the terminal', 30_000, async () => ((await page.locator('.xterm-rows').textContent())?.includes('LINE-200') ? true : undefined));
    await same(page, 'drawer-chat', ['section.board down', 'div.tabs-content.dbody down', 'terminal down']);
    await still(page, 'drawer', [TAB_BODY, '.board', '.sessiontab[data-state="active"]']);
    // The chat keeps off the edges of its pane, and scrolls in a window too low for its terminal.
    const chat = page.locator('.chatpane');
    const edges = await chat.evaluate((el) => {
      const [pane, name, term] = [el, el.querySelector('h3')!, el.querySelector('.termhost')!].map((x) => x.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
      return [name.left - pane.left, name.top - pane.top, pane.right - term.right].map(Math.round);
    });
    if (edges.some((px) => px < 12)) fail(`the chat is at the edge of its pane: ${edges.join(', ')} px`);
    await page.setViewportSize({ width: 1280, height: 220 });
    await until('the chat to scroll in a low window', 3_000, async () => ((await chat.evaluate((el) => ((el.scrollTop = 999), el.scrollTop))) > 0 ? true : undefined));
    await page.setViewportSize(WIDE);
    await page.waitForTimeout(400);
    await drag(page, 'div.tabs-content.dbody', TAB_BODY);
    await moves(page, 'the criteria', TAB_BODY);
    // The terminal: its thumb is taken and dragged, and the wheel moves it.
    const first = () => page.locator('.xterm-rows').evaluate((el) => Number(/LINE-(\d+)/.exec(el.textContent!)?.[1]));
    const b = await find(page, 'terminal');
    await page.mouse.move(b.x + 4, b.y + b.at + b.thumb / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + 4, b.y + b.thumb / 2, { steps: 5 });
    await page.mouse.up();
    await until('the terminal to be dragged to its start', 3_000, async () => ((await first()) === 1 ? true : undefined));
    await page.locator('.xterm-screen').hover();
    await page.mouse.wheel(0, 400);
    await until('the wheel to move the terminal', 3_000, async () => ((await first()) > 1 ? true : undefined));
    await still(page, 'chat', ['.chatpane']);
    await button('Close the chat panel').click();
    console.log(`AT-1, AT-4: the pages, the drawer and the terminal: ${looked} bars`);

    // A diff: the lines across, in the shadow root, and the files down.
    await go(`#/board?bead=${changed}`);
    await tab('Diff');
    await button('Expand all').click();
    await until('the code', 20_000, async () => ((await bars(page)).some((x) => x.what === 'code.code') ? true : undefined));
    await same(page, 'diff', ['code.code across', 'div.dbody down']);
    await still(page, 'diff', ['.difftab .dbody']);
    const c = await find(page, 'code.code', 'across');
    await page.mouse.move(c.x + c.thumb / 2, c.y + 4);
    await page.mouse.down();
    await page.mouse.move(c.x + c.length, c.y + 4, { steps: 5 });
    await page.mouse.up();
    await until('the code to be dragged to its end', 3_000, async () => ((await find(page, 'code.code', 'across')).at > c.length - c.thumb - 2 ? true : undefined));

    // Narrow: bars in bars, a board that scrolls both ways, and the tabs that stay in view.
    await go(`#/board?bead=${bead}`);
    await tab('Criteria');
    await page.setViewportSize({ width: 640, height: 800 });
    await page.waitForTimeout(400);
    await same(page, 'narrow', ['section.board across', 'section.board down', 'div.pbody down', 'div.tabs-content.dbody down']);
    await still(page, 'narrow', ['.pbody']);
    const [inner, outer] = [page.locator(TAB_BODY), page.locator('.pbody')];
    await inner.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await inner.hover();
    await page.mouse.wheel(0, 200);
    await until('the drawer to go on where its list ends', 3_000, async () => ((await top(outer)) > 0 ? true : undefined));
    await outer.evaluate((el) => (el.scrollTop = el.scrollHeight));
    const stuck = await page.evaluate(() => ['.pbody', '.sessiontabs'].map((q) => document.querySelector(q)!.getBoundingClientRect().top)) as [number, number];
    if (stuck[1] < stuck[0] - 1) fail(`the tabs of the session scroll away: ${stuck.join(', ')}`);
    // With the details hidden the session goes to the edge of the drawer.
    await button('Hide details').click();
    const gap = await page.evaluate(() => { const [a, b] = ['.pbody', '.session'].map((q) => document.querySelector(q)!.getBoundingClientRect().right) as [number, number]; return a - b; });
    if (Math.abs(gap) > 0.5) fail(`${gap} px beside the session with the details hidden`);
    await button('Show details').click();
    await page.setViewportSize(WIDE);

    // In a very low window the links keep a part one can read, and the dialog scrolls.
    await button('Relations').click();
    const links = page.getByRole('dialog').locator('[aria-busy]');
    await links.waitFor();
    await page.setViewportSize({ width: 640, height: 240 });
    const low = await links.evaluate((el) => el.clientHeight);
    if (low < 90) fail(`the links of a bead have ${low} px in a low window`);
    await page.keyboard.press('Escape');
    await links.waitFor({ state: 'detached' });
    await page.setViewportSize(WIDE);

    // Forms, in a dialog and in a sheet.
    await button('Edit').first().click();
    await page.locator('#eb-title').waitFor();
    await same(page, 'edit', ['div down', 'textarea.textarea down']);
    await still(page, 'the Edit sheet', ['[data-form-body]', '[data-slot="sheet-content"] textarea']);
    await page.keyboard.press('Escape');
    await page.locator('#eb-title').waitFor({ state: 'detached' });
    await page.locator('.appbar button', { hasText: 'New bead' }).click();
    const repos = page.locator('[data-slot="scroll-area-viewport"]');
    await button('Refresh').last().click();
    await until('the repos', 20_000, async () => ((await repos.locator('li').count()) > 12 ? true : undefined));
    // The repos end the form: what is below the edge of their list makes nothing longer.
    const blank = await page.locator('[data-form-body]').evaluate((el) => ((el.scrollTop = el.scrollHeight), el.getBoundingClientRect().bottom - el.querySelector('[data-slot="scroll-area"]')!.parentElement!.getBoundingClientRect().bottom));
    if (blank > 20) fail(`${blank} px of nothing under the repos`);
    await same(page, 'new', ['div down', 'scroll area down']);
    await still(page, 'New bead', ['[data-form-body]']);
    // shadcn's scroll area: the thumb, the wheel, and a tick below the edge that gets the focus.
    await repos.scrollIntoViewIfNeeded();
    await drag(page, 'scroll area', '[data-slot="scroll-area-viewport"]');
    await repos.hover();
    await page.mouse.wheel(0, 60);
    await until('the repos to scroll with the wheel', 3_000, async () => ((await top(repos)) > 0 ? true : undefined));
    await repos.evaluate((el) => (el.scrollTop = 0));
    await repos.getByRole('checkbox').first().focus();
    for (let i = 0; i < 12; i++) await page.keyboard.press('Tab');
    if (!(await top(repos))) fail('Tab through the repos does not scroll them');
    await page.keyboard.press('Escape');
    await page.locator('#nb-title').waitFor({ state: 'detached' });

    // Lists in dialogs. A long title is cut, and does not widen the list.
    await go(`#/milestones/${milestone}`);
    await button('Add beads').click();
    const list = page.getByRole('group', { name: 'Beads to add' });
    await list.getByRole('checkbox').first().waitFor();
    await same(page, 'add', ['div down']);
    await still(page, 'Add beads', ['[role="group"][aria-label="Beads to add"]']);
    if (await list.evaluate((el) => el.scrollWidth > el.clientWidth)) fail('a long title widens the list of Add beads');
    await page.keyboard.press('Escape');
    await go(`#/epics/${epic}`);
    await button('Actions').click();
    // It scrolls only in a very low window. This is as good.
    const menu = page.locator('[data-slot="dropdown-menu-content"]');
    await menu.evaluate((el) => void (el.style.maxHeight = '90px'));
    await same(page, 'menu', ['div.dropdown-menu-content down']);
    await menu.evaluate((el) => void (el.style.maxHeight = ''));
    await page.getByRole('menuitem', { name: 'Close', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('list', { name: 'Beads in it' }).waitFor();
    await page.setViewportSize({ width: 1280, height: 440 });
    await same(page, 'question', ['scroll area down']);
    await page.keyboard.press('Escape');

    // The sidebar, which shadcn gives no bar at all.
    await page.setViewportSize({ width: 1280, height: 220 });
    await button('Expand sidebar').click();
    await same(page, 'sidebar', ['div.sidebar-content down']);
    await page.setViewportSize(WIDE);

    // What the browser draws itself follows the theme.
    const schemes = [];
    for (const to of ['light', 'dark', 'contrast'] as const) {
      await look(page, to);
      schemes.push(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme));
    }
    if (schemes.join() !== 'light,dark,dark') fail(`the color-scheme of the themes is ${schemes.join()}`);
    console.log(`PASS: ${looked} bars are slim, with no track, seen at rest and stronger in use; nothing moves when one comes`);
    await quitApp(launched.app);
    launched = undefined;
    ok = true;
  } catch (e) {
    await launched?.page.screenshot({ path: path.join(s.box, 'failure.png') }).catch(() => undefined);
    throw e;
  } finally {
    if (launched) await quitApp(launched.app).catch(() => launched?.app.process().kill('SIGKILL'));
    await stopHost(s);
    if (ok) rmSync(s.box, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else console.error(`sandbox kept for inspection: ${s.box}`);
  }
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
