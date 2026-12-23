/**
 * End-to-end check (Linux): the percent complete on every epic and milestone of the desktop app.
 *
 *   npm run test:progress           (builds the UI first)
 *   node scripts/e2e/progress.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded, and adds epics and milestones that
 * are part done, almost done, done and empty. It reads the percent as text and as a screen reader gets it, in the list
 * and in the open item, with filters on and off, and measures the bar's colours in the three themes. Set
 * STRAND_E2E_SHOTS to a folder to keep screenshots. Needs a display, bd on PATH and git. The sandbox is removed on a
 * pass and kept on a failure.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { themeClasses, type Theme } from '../../src/core/theme.ts';
import { ROOT, api, fail, launchApp, quitApp, run, sandbox, stopHost, until, windowFit, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };
const THEMES: Theme[] = ['light', 'dark', 'contrast'];

/** What an item must show: its percent and the count beside it, or undefined with no beads. */
type Want = { title: string; percent: string; count: string } | { title: string; percent?: undefined; empty?: string };

async function setTheme(page: Page, theme: Theme): Promise<void> {
  await page.evaluate((on) => ['dark', 'contrast'].forEach((c) => document.documentElement.classList.toggle(c, on.includes(c))), themeClasses(theme));
  await page.waitForTimeout(300);
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const theme of THEMES) {
    await setTheme(page, theme);
    await page.screenshot({ path: path.join(dir, `${name}-${theme}.png`) });
  }
  await setTheme(page, 'light');
}

/** One item, in the list or open: the text on screen, and the bar in the accessibility tree. */
async function checkItem(where: string, box: Locator, want: Want): Promise<void> {
  const what = `${where}, ${want.title}`;
  await box.getByText(want.title, { exact: true }).first().waitFor({ timeout: 20_000 });
  const text = (await box.innerText()).replace(/\s+/g, ' ');
  const bars = box.getByRole('progressbar');
  if (want.percent === undefined) {
    if (want.empty ? !text.includes(want.empty) : !/\bNo (beads|children)\b/.test(text)) fail(`${what}: does not say it has no beads: ${text}`);
    if (/\d%/.test(text) || (await bars.count())) fail(`${what}: shows a percent or a bar with no beads: ${text}`);
    return;
  }
  const said = text.match(/\d+%/g) ?? [];
  if (said.join() !== want.percent) fail(`${what}: shows ${said.join() || 'no percent'}, not ${want.percent}`);
  if (!text.includes(want.count)) fail(`${what}: no "${want.count}" in ${text}`);
  if ((await bars.count()) !== 1) fail(`${what}: ${await bars.count()} progress bars`);
  const [min, now, max, spoken] = await bars.evaluate((el) => ['min', 'now', 'max', 'text'].map((k) => el.getAttribute(`aria-value${k}`)));
  if (min !== '0' || max !== '100' || `${now}%` !== want.percent || spoken !== want.percent) fail(`${what}: a screen reader gets ${now} of ${min} to ${max}`);
  // Once: the bar has a name and the value, and the text beside it is hidden from a screen reader. A link takes the
  // bar's value into its own name, so there it is read with the item.
  const tree = await box.ariaSnapshot();
  if (!tree.includes(`progressbar "Progress of ${want.title}"`)) fail(`${what}: the bar has no name in\n${tree}`);
  if (tree.split('\n').some((line) => (line.match(/\d%/g) ?? []).length > 1) || /text: .*\d%/.test(tree)) fail(`${what}: the percent is read twice in\n${tree}`);
  const beside = await bars.evaluate((el) => {
    const [bar, label] = [el.getBoundingClientRect(), el.parentElement!.nextElementSibling!.getBoundingClientRect()];
    return { gap: label.left - bar.right, off: Math.abs(label.top + label.height / 2 - (bar.top + bar.height / 2)), width: bar.width };
  });
  // A bar whose value changed slides there.
  await bars.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => undefined))).then(() => undefined));
  // Filled to the full height means done: that much of the bar, and no more, is.
  const filled = await bars.evaluate((el) => {
    const bar = el.getBoundingClientRect();
    // shadcn's filled part is as wide as the bar and moved to the left. The open part lies over the end of it.
    const open = el.nextElementSibling?.getBoundingClientRect().left ?? bar.right;
    const fill = el.querySelector('[data-slot="progress-indicator"]')!.getBoundingClientRect();
    return ((Math.min(fill.right, open) - bar.left) / bar.width) * 100;
  });
  if (Math.abs(filled - Number(now)) > 2) fail(`${what}: the bar looks ${filled.toFixed(0)}% done at ${want.percent}`);
  if (beside.gap < 0 || beside.gap > 40 || beside.off > 3 || beside.width < 40) fail(`${what}: the percent is not beside the bar: ${JSON.stringify(beside)}`);
}

/** The lowest contrast of the parts of every bar on screen against the track and the card, and of the percents on the card. */
const contrasts = (page: Page) =>
  page.evaluate(() => {
    const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
    const light = (colour: string): number => {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = colour;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = [...ctx.getImageData(0, 0, 1, 1).data].map((x) => x / 255) as [number, number, number, number];
      if (a < 1) throw new Error(`${colour} is not opaque`);
      const [R, G, B] = [r, g, b].map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)) as [number, number, number];
      return 0.2126 * R + 0.7152 * G + 0.0722 * B;
    };
    const ratio = (a: string, b: string) => {
      const [x, y] = [light(a), light(b)];
      return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    };
    let [bar, text] = [Infinity, Infinity];
    const seen: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>('main [role="progressbar"]')) {
      for (let p: HTMLElement | null = el; p; p = p.parentElement) if (getComputedStyle(p).opacity !== '1') throw new Error('a bar is faded');
      const card = getComputedStyle(el.closest('[data-slot="card"]')!).backgroundColor;
      const track = getComputedStyle(el).backgroundColor;
      for (const part of [el.firstElementChild!, ...el.parentElement!.querySelectorAll('i')]) {
        const s = getComputedStyle(part);
        const outline = /(oklch|oklab|rgb|lab|color)\([^)]*\)(?= 0px 0px 0px 1px inset)/.exec(s.boxShadow)?.[0];
        const colour = outline ?? s.backgroundColor;
        if (!seen.includes(colour)) seen.push(colour);
        bar = Math.min(bar, ratio(colour, track), ratio(colour, card));
      }
      text = Math.min(text, ratio(getComputedStyle(el.parentElement!.nextElementSibling!).color, card));
    }
    return { bar, text, colours: seen.length };
  });

/** The page does not scroll sideways, and no bar or percent leaves its card. */
async function checkFit(page: Page, name: string): Promise<void> {
  const bad = await page.evaluate(() => {
    const out: string[] = [];
    const main = document.querySelector('main')!;
    if (main.scrollWidth > main.clientWidth) out.push('the page scrolls sideways');
    const bars = [...main.querySelectorAll('[role="progressbar"]')];
    if (bars.length < 3) out.push(`${bars.length} bars`);
    for (const el of bars) {
      const card = el.closest('[data-slot="card"]')!.getBoundingClientRect();
      const label = el.parentElement!.nextElementSibling as HTMLElement;
      const b = label.getBoundingClientRect();
      if (b.right > card.right || label.scrollWidth > label.clientWidth || b.height > 24) out.push(`${label.textContent} does not fit`);
      if (el.getBoundingClientRect().width < 40) out.push(`the bar of ${label.textContent} is ${el.getBoundingClientRect().width} px`);
    }
    return out;
  });
  bad.push(...(await windowFit(page)));
  if (bad.length) fail(`${name}: ${bad.join('; ')}`);
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:progress does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  let ok = false;
  let launched: Launched | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const tracker = path.join(s.ws, 'tracker');
    const bd = (...args: string[]) => run('bd', args, s.env, tracker);
    const made = async (title: string, ...args: string[]) => (JSON.parse(await bd('create', title, '--json', ...args)) as { id: string }).id;
    // The demo epic has 1 of 8 closed. "other" is a child that waits on an epic, so it is open and neither ready nor blocked.
    const all = await made('All done', '--type', 'epic', '--priority', '2');
    const closed = [await made('First', '--type', 'task', '--parent', all), await made('Second', '--type', 'task', '--parent', all)];
    await bd('close', ...closed);
    await made('Nothing in it', '--type', 'epic', '--priority', '2');
    const waiting = await made('Waits on the demo epic', '--type', 'epic', '--priority', '2');
    await made('Under the waiting epic', '--type', 'task', '--parent', waiting);
    await bd('dep', 'add', waiting, id('epic'));
    const ready = await made('All ready', '--type', 'epic', '--priority', '2');
    const next = await made('Ready one', '--type', 'task', '--parent', ready);
    await made('Ready two', '--type', 'task', '--parent', ready);
    const umbrella = await made('Holds epics', '--type', 'epic', '--priority', '2');
    const sub = await made('Half done', '--type', 'epic', '--priority', '2', '--parent', umbrella);
    await bd('close', await made('Half one', '--type', 'task', '--parent', sub));
    await made('Half two', '--type', 'task', '--parent', sub);

    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await page.setViewportSize(WIDE);
    const post = async (at: string, body: unknown) => {
      const r = await api(page, at, { method: 'POST', body });
      if (r.status >= 300) fail(`${at} answered ${r.status}: ${r.text}`);
      return r.text;
    };
    const milestone = async (title: string, ids: string[]) => {
      const m = (JSON.parse(await post('/api/beads', { type: 'milestone', title })) as { id: string }).id;
      if (ids.length) await post('/api/milestones/assign', { ids, milestone: m });
      return m;
    };
    const part = await milestone('Part done', [closed[0]!, id('bug'), id('build')]);
    const whole = await milestone('Shipped', [closed[1]!]);
    await milestone('Not started', [id('verify')]);
    await milestone('Empty one', []);
    await bd('close', whole);

    const EPICS: Want[] = [
      { title: 'Orders export v2', percent: '13%', count: '1/8 closed' },
      { title: 'All done', percent: '100%', count: '2/2 closed' },
      { title: 'Waits on the demo epic', percent: '0%', count: '0/1 closed' },
      { title: 'Nothing in it' },
      { title: 'All ready', percent: '0%', count: '0/2 closed' },
      { title: 'Half done', percent: '50%', count: '1/2 closed' },
      { title: 'Holds epics', empty: 'No beads of its own' },
    ];
    const MILESTONES: (Want & { open?: string })[] = [
      { title: 'Part done', percent: '33%', count: '1/3 done', open: '1 of 3 done' },
      { title: 'Shipped', percent: '100%', count: '1/1 done', open: '1 of 1 done' },
      { title: 'Not started', percent: '0%', count: '0/1 done', open: '0 of 1 done' },
      { title: 'Empty one' },
    ];
    const go = async (hash: string) => {
      await page.evaluate((h) => void (location.hash = h), hash);
      await page.locator('main .elist').waitFor({ timeout: 20_000 });
      await page.waitForTimeout(300);
    };
    const opened = page.locator('main .epics > [data-slot="card"]');
    const checkAll = async (view: string, list: (Want & { open?: string })[]) => {
      const items = page.locator('main .elist .cardwrap');
      await items.filter({ hasText: list[0]!.title }).first().waitFor({ timeout: 20_000 });
      if ((await items.count()) !== list.length) fail(`${view}: ${await items.count()} items in the list, not ${list.length}`);
      for (const want of list) {
        const item = items.filter({ has: page.getByText(want.title, { exact: true }) });
        await checkItem(`${view} list`, item, want);
        await item.getByRole('link').click();
        await opened.getByRole('heading', { name: want.title, exact: true }).waitFor({ timeout: 10_000 });
        await checkItem(`${view} open`, opened, want.percent !== undefined && want.open ? { ...want, count: want.open } : want);
      }
      console.log(`AT-1, AT-3 ${view}: ${list.map((w) => `${w.title} ${w.percent ?? 'no beads'}`).join(', ')}, in the list and open`);
    };

    await go('#/milestones');
    await checkAll('Milestones', MILESTONES);
    await go('#/epics');
    await checkAll('Epics, Hide closed on', EPICS);
    const rows = async () => {
      await page.locator('main .elist a', { hasText: 'Orders export v2' }).click();
      await opened.getByRole('heading', { name: 'Orders export v2', exact: true }).waitFor({ timeout: 10_000 });
      return page.locator('main table tbody tr').count();
    };
    const hidden = await rows();
    await page.getByRole('checkbox', { name: 'Hide closed' }).click();
    if ((await rows()) !== hidden + 1) fail('Hide closed does not change the rows, so the check proves nothing');
    await checkAll('Epics, Hide closed off', EPICS);
    const stored = await page.evaluate(() => localStorage.getItem('cockpit.epics.view'));
    for (const [what, view] of [['Status closed', { status: ['closed'] }], ['a text', { text: 'export' }], ['Blocked', { blocked: true }]] as const) {
      await page.evaluate((v) => localStorage.setItem('cockpit.epics.view', JSON.stringify(v)), { ...JSON.parse(stored ?? '{}'), ...view, hideEmptyEpics: false });
      await page.reload();
      await go('#/epics');
      if ((await rows()) >= hidden) fail(`the filter ${what} does not change the rows`);
      await checkAll(`Epics, filter ${what}`, EPICS);
      await page.locator('main .elist a', { hasText: 'Nothing in it' }).click();
      await opened.getByText('No children yet.').waitFor({ timeout: 10_000 });
      if (await opened.getByText('for the whole epic').count()) fail(`the filter ${what}: an empty epic speaks of its counts`);
    }
    await page.evaluate(() => localStorage.removeItem('cockpit.epics.view'));
    await page.reload();
    console.log('AT-4: no filter changed a percent');

    for (const theme of THEMES) {
      const [bar, text] = theme === 'contrast' ? [7, 7] : [3, 4.5];
      for (const [hash, colours] of [[`#/epics/${id('epic')}`, 4], [`#/milestones/${part}`, 2]] as const) {
        await go(hash);
        await setTheme(page, theme);
        const got = await contrasts(page);
        if (got.colours < colours) fail(`${hash} in ${theme}: only ${got.colours} colours on the bars`);
        if (!(got.bar >= bar && got.text >= text)) fail(`${hash} in ${theme}: ${JSON.stringify(got)}`);
        console.log(`AT-5 ${hash.split('/')[1]} in ${theme}: the bars reach ${got.bar.toFixed(1)}:1, the percents ${got.text.toFixed(1)}:1`);
      }
    }
    await setTheme(page, 'light');

    // A bead that closes while the page is open: the next poll moves the percent, in the list and in the open item.
    await go(`#/epics/${ready}`);
    const list = page.locator('main .elist .cardwrap').filter({ has: page.getByText('All ready', { exact: true }) });
    await checkItem('before a close, open', opened, { title: 'All ready', percent: '0%', count: '0/2 closed' });
    await bd('close', next);
    await until('the percent to change after a close', 45_000, async () => ((await opened.innerText()).includes('50%') ? true : undefined));
    for (const [where, box] of [['list', list], ['open', opened]] as const) await checkItem(`after a close, ${where}`, box, { title: 'All ready', percent: '50%', count: '1/2 closed' });
    await bd('reopen', next);
    await until('the percent to change back', 45_000, async () => ((await opened.innerText()).includes('0/2 closed') ? true : undefined));
    console.log('A close with the page open moved All ready from 0% to 50%, in the list and open; a reopen moved it back');
    await shot(page, 'epics-all-ready');
    await page.locator('main .elist .cardwrap').last().evaluate((el) => el.scrollIntoView({ block: 'end' }));
    await shot(page, 'epics-list-end');

    const views = [['epics', `#/epics/${id('epic')}`], ['milestones', `#/milestones/${part}`]] as const;
    for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
      await page.setViewportSize(viewport);
      for (const [name, hash] of views) {
        await go(hash);
        await checkFit(page, `${name} ${size}`);
        await shot(page, `${name}-${size}`);
        await opened.scrollIntoViewIfNeeded();
        await opened.evaluate((el) => el.scrollIntoView({ block: 'start' }));
        await shot(page, `${name}-${size}-open`);
      }
    }
    await page.setViewportSize(WIDE);
    await go(`${views[0][1]}?bead=${id('specify')}`);
    await page.getByRole('button', { name: /^Workspace chat/ }).first().click();
    await page.getByRole('complementary', { name: 'Workspace chat' }).waitFor({ timeout: 20_000 });
    await page.mouse.move(900, 300); // off the sidebar, which opens under the pointer
    for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
      await page.setViewportSize(viewport);
      for (const [name, hash] of views) {
        await go(`${hash}?bead=${id('specify')}`);
        await opened.evaluate((el) => el.scrollIntoView({ block: 'start' }));
        await checkFit(page, `${name} with the drawer and chat, ${size}`);
        await shot(page, `${name}-drawer-chat-${size}`);
      }
    }
    console.log('The bars and percents fit at 1280 and 640 px, with the drawer and the chat open too');

    await quitApp(app);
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
  console.log('PASS: every epic and milestone shows its percent');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
