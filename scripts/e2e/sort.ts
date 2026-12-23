/**
 * End-to-end check (Linux): every table of the desktop app sorts by each of its headings.
 *
 * The app runs in Tokyo's time with US English on screen and British dates, so a date in another zone or format shows.
 * The Board, which has no table, sorts by date created with its Sort list.
 *
 *   npm run test:sort           (builds the UI first)
 *   node scripts/e2e/sort.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded and more beads, comments and
 * sessions, so every column has values that differ. It reads the order from the cells on screen with comparators of
 * its own, so a wrong one in the app does not agree with itself. Set STRAND_E2E_SHOTS to a folder to keep
 * screenshots, light and dark, wide and narrow. Needs a display, bd on PATH and git. The sandbox is removed on a pass
 * and kept on a failure.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { ROOT, api, fail, launchApp, quitApp, run, sandbox, stopHost, until, windowFit, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };
/** With the list beside it the table has less room here than in a narrow window. */
const BETWEEN = [1200, 1150, 1100, 1024];

/** A heading that holds only buttons under it. Any other heading must sort. */
const CONTROLS = ['Remove'];

const STATUS = ['in progress', 'awaiting approval', 'ready', 'blocked', 'on hold', 'closed'];
const STAGE = ['Backlog', 'Specify', 'Build', 'Verify', 'Review', 'Done'];
const STATE = ['live', 'ended', 'archived'];

const byText = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true });
const byPlace = (list: string[]) => (a: string, b: string) => {
  if (!list.includes(a) || !list.includes(b)) fail(`${a} or ${b} is not one of ${list.join(', ')}`);
  return list.indexOf(a) - list.indexOf(b);
};
const byNumber = (a: string, b: string) => Number(/\d+/.exec(a)![0]) - Number(/\d+/.exec(b)![0]);
/** Letters, then each number by size. */
const byId = (a: string, b: string) => {
  const [x, y] = [a.split(/(\d+)/), b.split(/(\d+)/)];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const c = i % 2 ? Number(x[i]) - Number(y[i]) : x[i]! < y[i]! ? -1 : x[i]! > y[i]! ? 1 : 0;
    if (c) return c;
  }
  return x.length - y.length;
};

/** How each column's cells compare. A new column fails here until it says what its order is. */
const ORDER: Record<string, (a: string, b: string) => number> = {
  Queue: byNumber,
  Child: byId,
  Bead: byId,
  Epic: byId,
  Prio: byNumber,
  Title: byText,
  Type: byText,
  Status: byPlace(STATUS),
  Stage: byPlace(STAGE),
  'Date created': (a, b) => Date.parse(a) - Date.parse(b),
  'Blocked by': byId,
  Session: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  Started: (a, b) => Date.parse(`${a.replace(' ', 'T')}Z`) - Date.parse(`${b.replace(' ', 'T')}Z`),
  State: byPlace(STATE),
  When: (a, b) => Date.parse(a) - Date.parse(b),
  Who: byText,
  Comment: byText,
};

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

/** What a cell says, as the engineer reads it. The epic's dot has its id in its name, and a date its moment. */
const column = (table: Locator, i: number): Promise<string[]> =>
  table.locator('tbody tr').evaluateAll(
    (rows, n) =>
      rows.map((r) => {
        const cell = (r as HTMLTableRowElement).cells[n]!;
        const time = cell.querySelector('time');
        if (time) return time.dateTime;
        const dot = cell.querySelector<HTMLElement>('[aria-label^="Epic "]');
        const text = dot ? dot.ariaLabel!.split(' ')[1]! : (cell.querySelector('a') ?? cell).textContent!.trim();
        return text === '—' || (cell.querySelector('[role="checkbox"]') && !/#\d/.test(text)) ? '' : text;
      }),
    i,
  );

const headings = (table: Locator) =>
  table.locator('thead th').evaluateAll((ths) => ths.map((th) => ({ label: th.textContent!.trim(), sort: th.getAttribute('aria-sort'), buttons: th.querySelectorAll('button').length })));

/** The one sorted heading, or undefined. */
async function sorted(table: Locator): Promise<string | undefined> {
  const on = (await headings(table)).filter((h) => h.sort !== null);
  if (on.length > 1) fail(`${on.map((h) => h.label).join(' and ')} are both marked as sorted`);
  return on[0] && `${on[0].label} ${on[0].sort}`;
}

function inOrder(what: string, label: string, dir: 'ascending' | 'descending', cells: string[]): void {
  const cmp = ORDER[label] ?? fail(`${what}: no order known for the column ${label}`);
  const filled = cells.filter((c) => c !== '');
  if (cells.slice(0, filled.length).some((c) => c === '')) fail(`${what}: empty values are not last: ${JSON.stringify(cells)}`);
  for (let i = 1; i < filled.length; i++) {
    const c = cmp(filled[i - 1]!, filled[i]!);
    if (dir === 'ascending' ? c > 0 : c < 0) fail(`${what}: ${filled[i - 1]} is before ${filled[i]} in ${JSON.stringify(cells)}`);
  }
  if (!filled.some((c) => cmp(c, filled[0]!) !== 0)) fail(`${what}: every value is the same, so the check proves nothing: ${JSON.stringify(cells)}`);
}

/** AT-1 and AT-2 on one table: each heading both ways, by pointer, then by keyboard. `cells` reads a column. */
async function checkTable(page: Page, name: string, table: Locator, cells = column): Promise<void> {
  await table.waitFor({ timeout: 20_000 });
  const all = await headings(table);
  const rows = (await table.locator('tbody tr').count());
  const done: string[] = [];
  for (const [i, h] of all.entries()) {
    if (h.buttons === 0 && CONTROLS.includes(h.label)) continue;
    if (h.buttons !== 1) fail(`${name}: the column ${h.label || i} cannot sort`);
    const button = table.locator('thead th').nth(i).getByRole('button', { name: h.label, exact: true });
    // From another column, so that the first press is always ascending.
    await table.locator('thead th button').nth(i === 0 ? 1 : 0).click();
    for (const [press, dir] of [['click', 'ascending'], ['click', 'descending'], ['Enter', 'ascending'], ['Space', 'descending']] as const) {
      const what = `${name}, ${h.label} ${dir} by ${press}`;
      if (press === 'click') await button.click();
      else {
        await button.focus();
        await page.keyboard.press(press);
      }
      const now = await sorted(table);
      if (now !== `${h.label} ${dir}`) fail(`${what}: the table says ${now}`);
      inOrder(what, h.label, dir, await cells(table, i));
      if ((await table.locator('tbody tr').count()) !== rows) fail(`${what}: rows came or went`);
      const icon = await button.locator('svg').evaluate((el) => ({ down: el.classList.contains('lucide-arrow-down'), seen: getComputedStyle(el).opacity }));
      if (icon.down !== (dir === 'descending') || icon.seen !== '1') fail(`${what}: the arrow is ${JSON.stringify(icon)}`);
      if (press !== 'click' && !(await button.evaluate((el) => el === document.activeElement && getComputedStyle(el).boxShadow !== 'none'))) fail(`${what}: no visible focus on the heading`);
    }
    done.push(h.label);
  }
  console.log(`AT-1, AT-2 ${name}: ${done.join(', ')} sort both ways over ${rows} rows, by pointer, Enter and Space`);
}

/**
 * Headings stay inside their cell, on one line, or two in a narrow table for the ones of two words, and the page does not scroll sideways. With `tables`, every column is in
 * view without scrolling the table, buttons included; only Blocked by, on Epics, may be cut.
 */
async function checkFit(page: Page, name: string, tables = true): Promise<void> {
  const bad = await page.evaluate((tables) => {
    const out: string[] = [];
    for (const pane of document.querySelectorAll('main, .dbody')) if (pane.scrollWidth > pane.clientWidth) out.push(`${pane.className || pane.tagName} scrolls sideways`);
    for (const box of document.querySelectorAll('[data-slot="table-container"]')) {
      if (!box.clientWidth || !tables) continue;
      const edge = box.getBoundingClientRect().left + box.clientWidth + 1;
      const cut = [...box.querySelectorAll('th')].filter((th) => th.getBoundingClientRect().right > edge).map((th) => th.textContent!.trim());
      if (cut.some((c) => c !== 'Blocked by')) out.push(`${cut.join(' and ')} out of view, the table is ${box.scrollWidth} px in ${box.clientWidth}`);
    }
    for (const th of document.querySelectorAll('th')) {
      const [cell, b] = [th.getBoundingClientRect(), th.querySelector('button')?.getBoundingClientRect()];
      if (!cell.width) continue;
      if (cell.height > 42) out.push(`${th.textContent} is ${cell.height} px high`);
      if (b && b.height > 26 && !(th.closest('[data-slot="table-container"]')!.clientWidth < 900 && th.textContent!.trim().includes(' '))) out.push(`${th.textContent} takes two lines`);
      if (b && (b.left < cell.left - 1 || b.right > cell.right + 1)) out.push(`${th.textContent} leaves its cell`);
    }
    return out;
  }, tables);
  bad.push(...(await windowFit(page)));
  if (bad.length) fail(`${name}: ${bad.join('; ')}`);
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:sort does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox({ TZ: 'Asia/Tokyo', LANG: 'en_US.UTF-8', LANGUAGE: 'en_US', LC_ALL: '', LC_TIME: 'en_GB.UTF-8' });
  let ok = false;
  let launched: Launched | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const [epic, specify, bug] = [id('epic'), id('specify'), id('bug')];
    const tracker = path.join(s.ws, 'tracker');
    const bd = (args: string[], env = s.env) => run('bd', args, env, tracker);
    const made = async (title: string, ...args: string[]) => (JSON.parse(await bd(['create', title, '--json', ...args])) as { id: string }).id;
    // Ids up to .13, so that .9 before .10 is by number; two waits, two to queue, a second epic.
    const waits = await made('Waits on the bug', '--type', 'chore', '--priority', '4', '--parent', epic);
    await bd(['dep', 'add', waits, bug]);
    for (const [title, p] of [['apple picking', '3'], ['Zebra crossing', '1'], ['Banana split', '2']] as const) await made(title, '--type', 'task', '--priority', p, '--parent', epic);
    const other = await made('Second epic', '--type', 'epic', '--priority', '2');
    await made('Under the second epic', '--type', 'bug', '--priority', '2', '--parent', other);
    for (const [n, title] of [[9, 'Quote every field'], [101, 'Add a footer']] as const) {
      await bd(['create', title, '--type', 'task', '--priority', '1', '--parent', epic, '--acceptance', '- [x] Done (check: true) (verified: ok)', '--notes', 'plan-approved 2026-01-01T00:00:00.000Z', '--labels', `repo:orders-service,branch:demo/r${n},pr:demo/orders-service#${n}`]);
    }
    // bd takes a date created only with an import: one of last year and two of this one. The last has a long title,
    // a long word and a long id, so the tables are as wide as they get.
    const year = new Date().getFullYear();
    const old = [[21, 'Oldest of all', `${year - 1}-03-04T23:30:00Z`], [22, 'Made in January', `${year}-01-10T12:00:00Z`], [23, 'Made in January too', `${year}-01-10T12:00:00Z`], [1234, 'Move the loader of the configuration to a file of its own before the next release', `${year - 1}-11-28T10:00:00Z`]] as const;
    const jsonl = path.join(s.box, 'old.jsonl');
    writeFileSync(
      jsonl,
      old.map(([n, title, at]) => `${JSON.stringify({ id: `${epic}.${n}`, title, status: 'open', priority: 2, issue_type: 'task', created_at: at, updated_at: at, dependencies: [{ issue_id: `${epic}.${n}`, depends_on_id: epic, type: 'parent-child' }] })}\n`).join(''),
    );
    await bd(['import', jsonl]);
    await new Promise((r) => setTimeout(r, 1100));
    await bd(['comments', 'add', specify, 'A third voice.'], { ...s.env, BEADS_ACTOR: 'Zoe' });
    const index = path.join(tracker, '.strand', 'sessions');
    for (const [n, day, end, archived] of [[9, 3, true, false], [10, 2, true, true], [11, 4, false, false]] as const) {
      const sessionId = `demo-old-${n}`;
      const entry = { sessionId, beadId: specify, startedAt: `2026-01-0${day}T10:00:00.000Z`, ...(end && { endedAt: `2026-01-0${day}T11:00:00.000Z` }), ...(archived && { archived: true }) };
      writeFileSync(path.join(index, `${sessionId}.json`), JSON.stringify(entry));
    }

    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await page.setViewportSize(WIDE);
    const post = async (at: string, body: unknown) => {
      const r = await api(page, at, { method: 'POST', body });
      if (r.status >= 300) fail(`${at} answered ${r.status}: ${r.text}`);
      return r.text;
    };
    const milestone = (JSON.parse(await post('/api/beads', { type: 'milestone', title: 'MVP' })) as { id: string }).id;
    const cards = (JSON.parse((await api(page, '/api/board')).text) as { cards: { id: string; type: string; stage: string; title: string; createdAt?: string }[] }).cards;
    await post('/api/milestones/assign', { ids: cards.filter((c) => c.type !== 'epic').map((c) => c.id), milestone });
    const queue = cards.filter((c) => c.stage === 'backlog' && ['Banana split', 'apple picking'].includes(c.title)).map((c) => c.id);
    await post('/api/queue', { ids: queue });

    const go = async (hash: string) => {
      await page.evaluate((h) => void (location.hash = h), hash);
      await page.locator('main table, main .board').first().waitFor({ timeout: 20_000 });
      await page.waitForTimeout(300);
    };
    const inPage = page.locator('main table');
    const activity = async (hash: string) => {
      await go(`${hash}?bead=${specify}`);
      await page.getByRole('tab', { name: 'Activity' }).click();
    };
    const sessions = page.getByRole('region', { name: 'Sessions' }).locator('table');
    const comments = page.getByRole('region', { name: 'Comments' }).locator('table');

    // Board has no table. If it gets one, this check has to know.
    await go('#/board');
    if (await inPage.count()) fail('Board has a table now: check it here');
    const list = page.getByLabel('Sort', { exact: true });
    await list.selectOption({ label: 'Date created' });
    const backlog = page.locator('.board .col').first();
    const madeAt = new Map(cards.map((c) => [c.id, c.createdAt ?? fail(`${c.id} has no date created`)]));
    const checkBoard = async (dir: 'ascending' | 'descending') => {
      await backlog.locator('[data-bead-id]').first().waitFor({ timeout: 20_000 });
      const shown = await backlog.locator('[data-bead-id]').evaluateAll((as) => as.map((a) => a.getAttribute('data-bead-id')!));
      inOrder(`Board, date created ${dir}`, 'Date created', dir, shown.map((x) => madeAt.get(x) ?? fail(`the card ${x} is not on the API`)));
      const [a, b] = [22, 23].map((n) => shown.indexOf(`${epic}.${n}`));
      if (a! < 0 || b !== a! + 1) fail(`Board, date created ${dir}: beads of the same moment are not by id: ${shown.join(', ')}`);
    };
    const direction = page.getByRole('button', { name: /^Sort direction/ });
    await checkBoard('ascending');
    await direction.click();
    await checkBoard('descending');
    await page.reload();
    await go('#/board');
    if ((await list.inputValue()) !== 'created') fail(`after a reload the Board sorts by ${await list.inputValue()}`);
    await checkBoard('descending');
    for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
      await page.setViewportSize(viewport);
      const bad = await windowFit(page);
      if (bad.length) fail(`board ${size}: ${bad.join('; ')}`);
      await shot(page, `board-${size}`);
    }
    await page.setViewportSize(WIDE);
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    console.log('Board: Date created in the Sort list sorts a column both ways, beads of the same moment by id, and a reload keeps it');

    await go(`#/epics/${epic}`);
    await page.getByRole('checkbox', { name: 'Hide closed' }).click();
    await checkTable(page, 'Epics', inPage);
    for (const [n, want, full] of [[21, `5 Mar ${year - 1}`, `5 March ${year - 1}`], [22, '10 Jan', `10 January ${year}`]] as const) {
      const t = await inPage.locator('tr', { hasText: `${epic}.${n}` }).locator('time').evaluate((el) => ({ text: el.textContent!, title: el.getAttribute('title')! }));
      if (t.text !== want || !t.title.includes(full) || !/\d\d:\d\d$/.test(t.title)) fail(`the date created of ${epic}.${n} reads ${JSON.stringify(t)}, not ${want}`);
    }
    await go(`#/milestones/${milestone}`);
    await checkTable(page, 'Milestones', inPage);
    await activity(`#/milestones/${milestone}`);
    await checkTable(page, 'Sessions', sessions);
    if (!(await column(sessions, 1)).includes('2026-01-03 19:00')) fail(`the sessions are not in local time: ${(await column(sessions, 1)).join(', ')}`);
    // The page shows a comment's minute and these are seconds apart, so the time comes from the API, by the text.
    const said = new Map((JSON.parse((await api(page, `/api/beads/${specify}`)).text) as { comments: { text: string; created_at: string }[] }).comments.map((c) => [c.text, c.created_at]));
    await checkTable(page, 'Comments', comments, async (table, i) => (i === 0 ? (await column(table, 2)).map((text) => said.get(text) ?? fail(`no comment says ${text}`)) : column(table, i)));
    for (const tab of await page.locator('.detail').getByRole('tab').all()) {
      await tab.click();
      await page.waitForTimeout(200);
      const n = await page.locator('.dbody table').count();
      if (n !== ((await tab.textContent())!.startsWith('Activity') ? 2 : 0)) fail(`the tab ${await tab.textContent()} has ${n} tables: check them here`);
    }

    // One order, two controls: the select and the headings of Epics.
    await go(`#/epics/${epic}`);
    const select = page.getByLabel('Sort', { exact: true });
    await select.selectOption('stage');
    const before = await sorted(inPage);
    if (!before?.startsWith('Stage ')) fail(`the select says Stage, the table ${before}`);
    await inPage.getByRole('button', { name: 'Blocked by', exact: true }).click();
    if ((await select.inputValue()) !== 'blockedBy') fail(`the table is by Blocked by, the select says ${await select.inputValue()}`);
    await page.getByRole('button', { name: 'Clear', exact: true }).click();
    if ((await sorted(inPage)) !== 'Prio ascending' || (await select.inputValue()) !== 'priority') fail('Clear does not bring the default order back');
    console.log('Epics: the Sort select and the headings follow each other; Clear goes back to Prio');

    // A live update: rows move, the sort, the ticks and the focus stay. Ticks keep their own order.
    await inPage.getByRole('button', { name: 'Title', exact: true }).click();
    const tick = (title: string) => inPage.locator('tr', { hasText: title }).getByRole('checkbox');
    await tick('Zebra crossing').click();
    await tick('Waits on the bug').click();
    const picked = await inPage.locator('tr', { hasText: 'Waits on the bug' }).evaluate((tr) => (tr as HTMLTableRowElement).cells[0]!.textContent!.trim());
    if (picked !== '2') fail(`the second tick is number ${picked}`);
    const first = async () => (await column(inPage, 3))[0];
    if ((await first()) === 'Waits on the bug') fail('the row to move is first already');
    await bd(['update', waits, '--title', 'AAA waits on the bug']);
    await until('the changed title on the page, first', 45_000, async () => ((await first()) === 'AAA waits on the bug' ? true : undefined));
    if ((await sorted(inPage)) !== 'Title ascending') fail(`after a live update the table is by ${await sorted(inPage)}`);
    const kept = await page.evaluate(() => ({ focus: document.activeElement?.getAttribute('aria-label'), ticks: document.querySelectorAll('main td [role="checkbox"][data-state="checked"]').length, number: document.activeElement?.closest('td')?.textContent?.trim() }));
    if (kept.focus !== `Queue ${waits}` || kept.ticks !== 2 || kept.number !== '2') fail(`after a live update: ${JSON.stringify(kept)}`);
    console.log('AT-5: a poll moved the row that had the focus; the sort, both ticks, their order and the focus stayed');

    // AT-4: each table has its own sort, and a reload keeps them; a broken one is the default.
    await go(`#/milestones/${milestone}`);
    await inPage.getByRole('button', { name: 'Stage', exact: true }).click();
    if ((await sorted(inPage)) === 'Stage ascending') await inPage.getByRole('button', { name: 'Stage', exact: true }).click();
    await activity(`#/milestones/${milestone}`);
    const want: [string, Locator, string][] = [
      [`#/epics/${epic}`, inPage, 'Title ascending'],
      [`#/milestones/${milestone}`, inPage, 'Stage descending'],
    ];
    const drawerWas = [await sorted(sessions), await sorted(comments)];
    await page.reload();
    for (const [hash, table, sort] of want) {
      await go(hash);
      if ((await sorted(table)) !== sort) fail(`after a reload ${hash} is by ${await sorted(table)}, not ${sort}`);
    }
    await activity(`#/milestones/${milestone}`);
    const drawerNow = [await sorted(sessions), await sorted(comments)];
    if (drawerNow.join() !== drawerWas.join() || drawerNow.includes(undefined)) fail(`after a reload the drawer is by ${drawerNow.join()}, not ${drawerWas.join()}`);
    await page.evaluate(() => {
      for (const k of Object.keys(localStorage)) if (k.endsWith('.sort') || k === 'cockpit.epics.view') localStorage.setItem(k, '{"by":"colour","sort":"colour","dir":"up"}');
    });
    await page.reload();
    for (const [hash, table] of want) {
      await go(hash);
      if ((await sorted(table)) !== 'Prio ascending') fail(`with a broken stored sort ${hash} is by ${await sorted(table)}`);
    }
    await activity(`#/milestones/${milestone}`);
    if ((await sorted(sessions)) !== 'Started ascending' || (await sorted(comments)) !== 'When descending') fail(`with a broken stored sort the drawer is by ${await sorted(sessions)} and ${await sorted(comments)}`);
    console.log(`AT-4: a reload keeps ${want.map((w) => w[2]).join(', ')}, ${drawerWas.join(', ')}, each its own; a broken value is the default`);

    // It fits, narrow and wide, with the drawer and the chat open too.
    for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
      await page.setViewportSize(viewport);
      for (const [name, hash] of [['epics', `#/epics/${epic}`], ['milestones', `#/milestones/${milestone}`]] as const) {
        await go(hash);
        await inPage.scrollIntoViewIfNeeded();
        await inPage.locator('thead').evaluate((el) => el.scrollIntoView({ block: 'start' }));
        await checkFit(page, `${name} ${size}`);
        await shot(page, `${name}-${size}`);
      }
      await activity(`#/milestones/${milestone}`);
      await checkFit(page, `drawer ${size}`);
      await shot(page, `drawer-${size}`);
    }
    for (const width of BETWEEN) {
      await page.setViewportSize({ width, height: 800 });
      for (const [name, hash] of [['epics', `#/epics/${epic}`], ['milestones', `#/milestones/${milestone}`]] as const) {
        await go(hash);
        await checkFit(page, `${name} at ${width}`);
        await inPage.locator('thead').evaluate((el) => el.scrollIntoView({ block: 'start' }));
        await shot(page, `${name}-${width}`);
      }
    }
    await page.setViewportSize(WIDE);
    await activity(`#/milestones/${milestone}`);
    await page.getByRole('button', { name: /^Workspace chat/ }).first().click();
    await page.getByRole('complementary', { name: 'Workspace chat' }).waitFor({ timeout: 20_000 });
    await page.mouse.move(900, 300); // off the sidebar, which opens under the pointer
    for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
      await page.setViewportSize(viewport);
      await page.waitForTimeout(400);
      await inPage.locator('thead').evaluate((el) => el.scrollIntoView({ block: 'start' }));
      // Wide, the chat leaves the page a quarter of the window: there the table scrolls in its card.
      await checkFit(page, `drawer and chat ${size}`, size === 'narrow');
      await shot(page, `drawer-chat-${size}`);
    }
    console.log('Headings keep to their cell and the page does not scroll sideways from 1280 to 640 px, with the drawer and the chat open too');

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
  console.log('PASS: every table sorts by every heading');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
