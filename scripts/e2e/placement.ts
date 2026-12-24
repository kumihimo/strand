/**
 * End-to-end check (Linux): icons and controls sit in the same place in every view of the desktop app.
 *
 *   npm run test:placement           (builds the UI first)
 *   node scripts/e2e/placement.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded, opens every view, tab, pane, menu
 * and dialog at 1280 and 640 px, and measures where the controls are: test/ui-placement.test.ts checks what the source
 * can show, this what only the screen can. All that is wrong is listed, not only the first. Set STRAND_E2E_SHOTS to a
 * folder to keep screenshots in the three themes. Needs a display, bd on PATH and git. The sandbox is removed on a pass
 * and kept on a failure.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostDir, hostFile } from '../../src/host/paths.ts';
import { ROOT, api, fail, launchApp, quitApp, run, sandbox, slowReads, stopHost, until, windowFit, type Launched } from './sandbox.ts';

const SIZES = [['wide', { width: 1280, height: 800 }], ['narrow', { width: 640, height: 800 }]] as const;
const WIDE = SIZES[0][1];

const wrong = new Set<string>();
const note = (where: string, what: string[]) => what.forEach((w) => void (wrong.has(`${where}: ${w}`) || (wrong.add(`${where}: ${w}`), console.log(`not ok ${where}: ${w}`))));

/** The rules that hold for every control on screen, whatever the view. */
function rules(): string[] {
  const out: string[] = [];
  const box = (e: Element) => e.getBoundingClientRect();
  const seen = (e: Element) => box(e).width > 1 && box(e).height > 1 && e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !e.closest('[inert]');
  const name = (b: Element) => b.getAttribute('aria-label') ?? b.textContent!.trim();
  // The title bar drags the window and holds its buttons: no control over it can be pressed.
  const header = document.querySelector('.appbar');
  // A question lies over the form that asks it, and comes after it in the page.
  const over = [...document.querySelectorAll('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')].at(-1);
  if (header && over) {
    if (box(over).top < box(header).bottom - 0.5) out.push(`the dialog starts ${Math.round(box(header).bottom - box(over).top)} px over the title bar`);
    if (box(over).bottom > innerHeight + 0.5) out.push('the dialog ends below the window');
  }
  const modal = over?.matches('[data-slot="dialog-content"], [data-slot="sheet-content"], [data-slot="alert-dialog-content"]') ? over : undefined;
  const question = modal?.matches('[role="alertdialog"]');
  const buttons = [...(modal ?? document).querySelectorAll<HTMLElement>('button:not([role="checkbox"], [role="switch"], [data-slot="radio-group-item"])')].filter(seen);
  // A radio button has its words in the label around it.
  for (const r of (modal ?? document).querySelectorAll<HTMLButtonElement>('[data-slot="radio-group-item"]')) {
    if (seen(r) && !r.labels[0]?.textContent?.trim()) out.push(`a radio button with no label: ${r.outerHTML.slice(0, 120)}`);
  }
  /** The text a sighted user reads on the button, with where it is. */
  const texts = (b: Element) => {
    const walk = document.createTreeWalker(b, NodeFilter.SHOW_TEXT);
    const found: { text: string; left: number; right: number }[] = [];
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (!n.textContent!.trim() || n.parentElement!.closest('.sr-only')) continue;
      const r = document.createRange();
      r.selectNodeContents(n);
      const at = r.getBoundingClientRect();
      if (at.width > 1) found.push({ text: n.textContent!.trim(), left: at.left, right: at.right });
    }
    return found;
  };
  for (const b of buttons) {
    const words = texts(b);
    const icons = [...b.querySelectorAll('svg')].filter(seen);
    if (!name(b)) out.push(`a button with no name: ${b.outerHTML.slice(0, 120)}`);
    if (words.some((w) => /[\u2039-\u203a\u2190-\u21ff\u00d7\u2715]|^\+ /.test(w.text))) out.push(`${name(b)}: a character stands for an icon`);
    // The X of a dialog is shadcn's own: a name, no tooltip.
    if (!words.length && !/^(dialog|sheet)-close$/.test(b.dataset.slot ?? '') && !b.closest('[data-slot="sidebar"]') && b.dataset.slot !== 'tooltip-trigger') out.push(`${name(b)}: only an icon, and no tooltip`);
    if (b.title) out.push(`${name(b)}: a title in place of the tooltip`);
    for (const i of words.length ? icons : []) {
      const after = box(i).left >= words.at(-1)!.right - 1;
      const mark = i.matches('.lucide-chevron-down') || !!b.closest('th');
      if (mark !== after) out.push(`${name(b)}: the icon is ${after ? 'after' : 'before'} the label`);
    }
    if (b.getAttribute('aria-haspopup') && words.length && !b.matches('[role="menuitem"], [aria-haspopup="dialog"]:not([data-state]), [data-slot="dialog-trigger"]') && !icons.some((i) => i.matches('.lucide-chevron-down'))) out.push(`${name(b)}: opens a menu and has no chevron`);
    if (b.getAttribute('aria-pressed') === 'true' && b.dataset.variant === 'default') out.push(`${name(b)}: pressed looks like the primary action`);
    // Nothing off the edge of the window or cut by what holds it, unless that scrolls.
    const bar = b.closest('.vrow');
    if (bar && box(b).right > box(bar).right + 1) out.push(`${name(b)}: out of view in the toolbar`);
    if (bar && name(b) === 'Clear' && Math.abs(box(bar).right - box(b).right) > 2) out.push(`Clear: ${Math.round(box(bar).right - box(b).right)} px from the right end of the toolbar`);
    if (box(b).left < -1 || box(b).right > innerWidth + 1) {
      if (!b.closest('.board, [data-slot="table-container"]')) out.push(`${name(b)}: off the side of the window (${Math.round(box(b).left)} to ${Math.round(box(b).right)})`);
    }
  }
  // In a bar the tab order is the order on screen: line by line, left to right.
  for (const bar of (modal ?? document).querySelectorAll('.appbar, .panelbar, .tabbar, .vrow, .chatpane > :first-child, [data-slot="dialog-footer"]')) {
    const all = [...bar.querySelectorAll<HTMLElement>('button, select, input')].filter((e) => seen(e) && e.tabIndex >= 0).map((e) => ({ n: name(e), x: box(e).left, y: box(e).top + box(e).height / 2 }));
    all.forEach((a, i) => {
      const p = all[i - 1];
      if (p && (a.y < p.y - 8 || (Math.abs(a.y - p.y) <= 8 && a.x < p.x))) out.push(`${a.n} is before ${p.n} on screen, after it by Tab`);
    });
  }
  // Close is the last control of its bar, at the right end.
  for (const bar of document.querySelectorAll('.panelbar, .chatpane > :first-child')) {
    if (!seen(bar)) continue;
    const last = [...bar.querySelectorAll('button')].filter(seen).at(-1);
    if (!last?.querySelector('.lucide-x')) out.push(`${bar.className.split(' ')[0]}: the last control is ${last && name(last)}, not close`);
    else {
      const style = getComputedStyle(bar.classList.contains('panelbar') ? bar : bar.parentElement!);
      // Without the scroll bar.
      const pane = bar.classList.contains('panelbar') ? bar : bar.parentElement!;
      const gap = box(pane).left + pane.clientLeft + pane.clientWidth - parseFloat(style.paddingRight) - box(last).right;
      if (Math.abs(gap) > 2) out.push(`${name(last)}: ${Math.round(gap)} px from the right end`);
      if (Math.round(box(last).width) !== 24) out.push(`${name(last)}: ${box(last).width} px wide, not 24`);
    }
  }
  // An open tooltip takes the first Escape, so the dialog would need two. The hover over a bead does not (hover.ts checks that).
  if (modal) for (const b of modal.querySelectorAll('[data-slot="tooltip-trigger"]:not([data-bead-hover])')) out.push(`${name(b)}: a tooltip in a dialog`);
  if (modal) {
    // Without the scrollbar.
    const right = box(modal).left + modal.clientLeft + modal.clientWidth;
    const top = box(modal).top - modal.scrollTop;
    const x = [...modal.querySelectorAll('button')].find((b) => b.querySelector('.lucide-x'));
    // A question is left by its buttons or Escape.
    if (question) x && out.push('a question has an X');
    else if (!x) out.push('no close at the top');
    else if (right - box(x).right > 14 || box(x).top - top > 14) out.push(`close is ${Math.round(right - box(x).right)} px from the right, ${Math.round(box(x).top - top)} from the top`);
    const cancel = buttons.find((b) => (question ? b.dataset.slot === 'alert-dialog-cancel' : name(b) === 'Cancel'));
    const foot = cancel?.closest('[data-slot="dialog-footer"], [data-slot="alert-dialog-footer"]');
    if (cancel && !foot) out.push('Cancel is not in a footer');
    // However long the form, its buttons are in view without a scroll.
    if (foot && (box(foot).bottom > box(modal).bottom + 1 || box(foot).top < box(modal).top)) out.push('the footer is out of view');
    if (foot) {
      const row = [...foot.querySelectorAll<HTMLElement>('button')].filter(seen);
      const last = row.at(-1)!;
      if (row[0] !== cancel) out.push(`the footer starts with ${name(row[0]!)}`);
      if (!/^(default|destructive)$/.test(last.dataset.variant!) || row.slice(0, -1).some((b) => b.dataset.variant !== 'outline')) out.push(`the footer reads ${row.map((b) => `${name(b)} (${b.dataset.variant})`).join(', ')}`);
      if (right - box(last).right > 18) out.push(`${name(last)}: ${Math.round(right - box(last).right)} px from the right edge`);
    }
  }
  // The drawer's bar is one line, and nothing of the details lies under the session.
  const close = document.querySelector('.panelbar button:has(.lucide-x)');
  if (!modal && close && box(close).top - box(close.closest('.panelbar')!).top > 8) out.push('the X of the drawer is on a second line');
  for (const e of document.querySelectorAll('.pbinfo > *')) {
    const cut = Math.min(box(e).bottom, box(e.parentElement!).bottom) - box(e).top;
    if (cut > 0 && cut < box(e).height - 1) out.push(`the drawer's bar cuts ${e.textContent} in half`);
  }
  const left = document.querySelector('.detail .left');
  if (!modal && left && seen(left)) for (const e of left.querySelectorAll('[role="tab"], .tabbar button')) if (seen(e) && box(e).right > box(left).right + 1) out.push(`${name(e)}: under the session`);
  for (const e of document.querySelectorAll('.session [role="tab"], .diffbar button')) if (seen(e) && box(e).right > box(e.closest('.session')!).right + 1) out.push(`${name(e)}: cut off by the session's side`);
  const sessions = document.querySelector('.sessbtn');
  if (sessions && !texts(sessions).some((t) => /^Sessions\b/.test(t.text))) out.push('the Sessions button does not say Sessions');
  return out;
}

const measured = async (page: Page) => [...(await page.evaluate(rules)), ...(await windowFit(page))];

/** Look at one surface at both widths: the rules, and screenshots in the three themes. */
async function look(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  for (const [size, viewport] of SIZES) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(250);
    note(`${name} ${size}`, await measured(page));
    if (!dir) continue;
    mkdirSync(dir, { recursive: true });
    for (const theme of ['light', 'dark', 'contrast'] as const) {
      await page.evaluate((t) => (document.documentElement.classList.remove('dark', 'contrast'), document.documentElement.classList.add(...({ light: [], dark: ['dark'], contrast: ['dark', 'contrast'] })[t])), theme);
      await page.waitForTimeout(250);
      await page.screenshot({ path: path.join(dir, `${name}-${size}-${theme}.png`) });
    }
    await page.evaluate(() => void document.documentElement.classList.remove('dark', 'contrast'));
  }
  await page.setViewportSize(WIDE);
  await page.waitForTimeout(250);
}

/** Where a control is, to compare the same one in two states. */
const at = (page: Page, name: string, within = '.detail') =>
  page.locator(within).getByRole('button', { name, exact: true }).evaluate((e) => [e.getBoundingClientRect().left, e.getBoundingClientRect().top].map(Math.round).join());

/** Widths between the two, with the panes side by side: the rules, and a real click on every tab. */
async function between(page: Page, name: string): Promise<void> {
  const pin = (to: 'Expand' | 'Collapse') => page.locator('[data-slot="sidebar"]').getByRole('button', { name: `${to} sidebar` }).click();
  for (const [size, width, pinned] of [['905', 905, false], ['950', 950, false], ['1100', 1100, false], ['pinned', 1280, true]] as const) {
    await page.setViewportSize({ width, height: 800 });
    if (pinned) await pin('Expand');
    await page.mouse.move(width / 2, 20);
    await page.waitForTimeout(500);
    note(`${name} ${size}`, await measured(page));
    if (process.env.STRAND_E2E_SHOTS) await page.screenshot({ path: path.join(process.env.STRAND_E2E_SHOTS, `${name}-${size}-light.png`) });
    for (const tab of ['Criteria', 'Spec', 'Activity', 'Artefacts', 'Files', 'Review', 'Diff', 'Session', 'Story']) {
      const t = page.getByRole('tab', { name: tab, exact: true });
      await t.click({ timeout: 2_000 }).catch(() => undefined);
      if ((await t.getAttribute('aria-selected')) !== 'true') note(`${name} ${size}`, [`a click on ${tab} does not reach it`]);
    }
    if (pinned) await pin('Collapse');
  }
  await page.setViewportSize(WIDE);
  await page.waitForTimeout(400);
}

/** Its first section, the one with the most text fields, and the longest. */
const SETTINGS = ['settings', 'settings/workspace', 'settings/tools'];

const focused = (page: Page) => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim() ?? '');

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:placement does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  let ok = false;
  let launched: Launched | undefined;
  let hostPid: number | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const [build, specify, blocked] = [id('build'), id('specify'), id('blocked')];
    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await page.setViewportSize(WIDE);
    page.on('dialog', (d) => void d.dismiss().catch(() => undefined));
    const button = (name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });
    const dialog = page.getByRole('dialog').or(page.getByRole('alertdialog'));
    const go = async (hash: string) => {
      await page.evaluate((h) => void (location.hash = h), hash);
      if (hash.includes('bead=')) await page.locator('.detail .tabbar').waitFor({ timeout: 20_000 });
      else await page.locator('main section[aria-label]:not([aria-busy="true"])').first().waitFor({ timeout: 20_000 });
      await page.waitForTimeout(400);
    };
    /** Close what is open and see the focus back on the control that opened it. */
    const closeTo = async (what: string, how: () => Promise<void>, opener: string) => {
      await how();
      await dialog.waitFor({ state: 'detached', timeout: 5_000 });
      await page.waitForTimeout(200);
      if ((await focused(page)) !== opener) note(what, [`after closing, focus is on "${(await focused(page)).slice(0, 40)}", not ${opener}`]);
    };
    const escape = () => page.keyboard.press('Escape');

    /** After `press` the focus comes to rest on a control named `want`. It has to stay: a refresh may still replace the control. */
    const lands = async (what: string, press: () => Promise<unknown>, want: RegExp) => {
      await press();
      const until = Date.now() + 25_000;
      while (Date.now() < until && !want.test(await focused(page))) await page.waitForTimeout(200);
      await page.waitForTimeout(1500);
      const now = await focused(page);
      if (!want.test(now) || (await page.evaluate(() => document.activeElement === document.body))) note(what, [`focus is on "${now.slice(0, 40)}", not ${want}`]);
    };
    const enter = (l: Locator) => l.focus().then(() => page.keyboard.press('Enter'));
    /** Typed text is not lost by any way out: each asks, and Keep editing goes back to the field. */
    const asks = async (what: string, open: () => Promise<unknown>, field: Locator, ways: Record<string, () => Promise<unknown>>) => {
      for (const [way, leave] of Object.entries(ways)) {
        if (!(await field.isVisible())) await open();
        await field.fill('Typed');
        await leave();
        await page.waitForTimeout(300);
        if ((await focused(page)) !== 'Keep editing') {
          note(what, [`${way} with text typed does not ask`]);
          continue;
        }
        if (way === 'Cancel') await look(page, `asks-${what.toLowerCase().replaceAll(' ', '-')}`);
        // By a press or by Escape, the question goes and the form stays.
        await (way === 'X' ? escape() : button('Keep editing').click());
        await button('Keep editing').waitFor({ state: 'detached', timeout: 5_000 });
        await page.waitForTimeout(200);
        if ((await field.inputValue()) !== 'Typed' || !(await field.evaluate((e) => e === document.activeElement))) note(what, [`${way}, Keep editing: the text or the focus is lost`]);
      }
      if (!(await field.isVisible())) return;
      await Object.values(ways)[0]!();
      await button('Discard').click();
      await field.waitFor({ state: 'detached', timeout: 5_000 });
      await page.waitForTimeout(300);
    };

    // The stand-in claude is an old version, so the app opens on Setup.
    await button('Skip for now').click();
    // Empty first: a milestones page with none.
    await go('#/milestones');
    await page.getByText('No milestones yet.').waitFor();
    await look(page, 'milestones-empty');
    const made = await api(page, '/api/beads', { method: 'POST', body: { type: 'milestone', title: 'MVP', due: '2027-03-01' } });
    if (made.status >= 300) fail(`creating a milestone answered ${made.status}: ${made.text}`);
    const milestone = (JSON.parse(made.text) as { id: string }).id;
    const put = await api(page, '/api/milestones/assign', { method: 'POST', body: { ids: [build, specify, blocked], milestone } });
    if (put.status >= 300) fail(`filling the milestone answered ${put.status}: ${put.text}`);

    // The Go menu lists every view of the sidebar, in its order, and its keys work.
    const go1 = page.getByRole('menuitem', { name: 'Go', exact: true });
    await go1.click();
    const views = (await page.locator('[data-slot="sidebar"] a').allTextContents()).map((v) => v.toLowerCase().trim()).filter((v) => v !== 'settings');
    const items = (await page.getByRole('menu').getByRole('menuitem').allTextContents()).map((v) => v.toLowerCase());
    if (views.length < 3 || views.some((v, i) => !items[i]?.startsWith(v))) note('Go menu', [`it lists ${items.join(', ')}; the sidebar has ${views.join(', ')}`]);
    await look(page, 'menu-go');
    await escape();
    for (const [key, want] of [['1', 'board'], ['2', 'epics'], ['3', 'milestones']] as const) {
      await page.keyboard.press(`Control+${key}`);
      await page.waitForTimeout(200);
      const hash = await page.evaluate(() => location.hash);
      if (!hash.startsWith(`#/${want}`)) note('Go menu', [`Ctrl+${key} shows ${hash}, not ${want}`]);
    }

    // In a narrow window the sidebar is a sheet, and View > Toggle sidebar opens it.
    await page.setViewportSize(SIZES[1][1]);
    const sheet = page.locator('[data-mobile="true"][data-slot="sidebar"]');
    const toggle = async () => {
      await page.getByRole('menuitem', { name: 'View', exact: true }).click();
      await page.getByRole('menuitem', { name: /^Toggle sidebar/ }).click();
      await sheet.waitFor({ timeout: 3_000 });
      await page.waitForTimeout(400);
    };
    await toggle();
    note('narrow sidebar', await measured(page));
    if (process.env.STRAND_E2E_SHOTS) await page.screenshot({ path: path.join(process.env.STRAND_E2E_SHOTS, 'sidebar-narrow-light.png') });
    await sheet.getByRole('link', { name: /^Epics/ }).click();
    await sheet.waitFor({ state: 'detached', timeout: 3_000 });
    if (!(await page.evaluate(() => location.hash)).startsWith('#/epics')) note('narrow sidebar', ['Epics did not open']);
    await page.waitForTimeout(300);
    if (!(await page.evaluate(() => !!document.activeElement?.closest('main')))) note('narrow sidebar', [`after Epics, focus is on "${(await focused(page)).slice(0, 40)}", not in the page`]);
    await toggle();
    await sheet.getByRole('button', { name: 'Workspace chat' }).click();
    await sheet.waitFor({ state: 'detached', timeout: 3_000 });
    await page.waitForTimeout(300);
    const inside = (sel: string) => page.evaluate((q) => !!document.activeElement?.closest(q), sel);
    if (!(await inside('.chatpane'))) note('narrow sidebar', [`after Workspace chat, focus is on ${await focused(page)}`]);
    // With the chat already open.
    await toggle();
    await sheet.getByRole('button', { name: 'Workspace chat' }).click();
    await sheet.waitFor({ state: 'detached', timeout: 3_000 });
    await page.waitForTimeout(300);
    if (!(await inside('.chatpane'))) note('narrow sidebar', ['after Workspace chat with the chat open, focus is not in the chat']);
    await toggle();
    await escape();
    await page.waitForTimeout(600);
    if (await sheet.count()) {
      note('narrow sidebar', ['one Escape does not close it']);
      await escape();
      await sheet.waitFor({ state: 'detached', timeout: 3_000 });
    }
    if (await page.evaluate(() => document.activeElement === document.body)) note('narrow sidebar', ['after Escape, focus is lost']);
    await page.getByRole('button', { name: 'Close the chat panel' }).click();
    await page.setViewportSize(WIDE);

    for (const view of ['board', 'epics', 'milestones', ...SETTINGS]) {
      await go(`#/${view}`);
      await look(page, view.replace('/', '-'));
    }

    // The header's dialog and menu.
    await go('#/epics');
    await button('+ New bead').click();
    await dialog.waitFor();
    await look(page, 'dialog-new-bead');
    await page.setViewportSize({ width: 640, height: 420 });
    await page.waitForTimeout(250);
    note('dialog-new-bead short', await measured(page));
    await dialog.locator('[data-form-body]').evaluate((e) => void (e.scrollTop = e.scrollHeight));
    await look(page, 'dialog-new-bead-end');
    await closeTo('New bead', () => dialog.getByRole('button', { name: 'Close', exact: true }).click(), '+ New bead');

    const newBead = async () => {
      await button('+ New bead').click();
      await page.locator('#nb-title').waitFor();
    };
    /** One Escape closes a form with nothing typed, with the focus on Refresh too. */
    const oneEscape = async (what: string) => {
      await dialog.getByRole('searchbox', { name: 'Filter repos' }).focus();
      await page.keyboard.press('Tab');
      await page.waitForTimeout(700);
      if ((await focused(page)) !== 'Refresh') note(what, ['Refresh is not after Filter repos by Tab']);
      await escape();
      await page.waitForTimeout(500);
      if (!(await dialog.count())) return;
      note(what, ['on Refresh one Escape does not close it']);
      await escape();
      await dialog.waitFor({ state: 'detached', timeout: 3_000 });
    };
    await newBead();
    await oneEscape('New bead');
    await asks('New bead', newBead, page.locator('#nb-title'), {
      Cancel: () => dialog.getByRole('button', { name: 'Cancel' }).click(),
      X: () => dialog.getByRole('button', { name: 'Close', exact: true }).click(),
      Escape: escape,
    });
    if ((await focused(page)) !== '+ New bead') note('New bead', [`after Discard, focus is on ${await focused(page)}`]);

    await go('#/milestones');
    await button('Add beads').click();
    await dialog.waitFor();
    await page.waitForTimeout(400);
    await look(page, 'dialog-add-beads');
    await closeTo('Add beads', escape, 'Add beads');
    const row = await page.locator('main tbody tr').first().evaluate((tr) => {
      const b = [...tr.querySelectorAll('button')].at(-1)!;
      return { last: b.closest('td') === tr.lastElementChild, text: b.textContent!.trim() };
    });
    if (!row.last || row.text !== 'Remove') note('milestones', [`a row ends with ${JSON.stringify(row)}`]);

    // The drawer: every tab, on the page with the most controls.
    await go(`#/board?bead=${specify}`);
    const seenAt = new Set<string>();
    for (const tab of ['Story', 'Criteria', 'Spec', 'Activity', 'Artefacts', 'Files', 'Review', 'Diff']) {
      await page.getByRole('tab', { name: tab, exact: true }).click();
      await page.waitForTimeout(tab === 'Files' || tab === 'Review' || tab === 'Diff' ? 1000 : 200);
      seenAt.add(`${await at(page, 'Relations')} ${await at(page, 'Actions')}`);
      await look(page, `drawer-${tab.toLowerCase()}`);
    }
    if (seenAt.size !== 1) note('drawer', [`Relations and Actions move between the tabs: ${[...seenAt].join(' | ')}`]);
    await page.getByRole('tab', { name: 'Session', exact: true }).click();
    await page.getByRole('tab', { name: 'Criteria', exact: true }).click();
    await button('Request changes').click();
    await look(page, 'drawer-request-changes');
    await page.locator('.detail form').getByRole('button', { name: 'Cancel' }).click();
    await page.waitForTimeout(200);
    if ((await focused(page)) !== 'Request changes') note('Request changes', [`after Cancel, focus is on ${await focused(page)}`]);

    await asks('Request changes', () => button('Request changes').click(), page.getByLabel('What should change'), {
      Cancel: () => page.locator('.detail form').getByRole('button', { name: 'Cancel' }).click(),
    });
    if ((await focused(page)) !== 'Request changes') note('Request changes', [`after Discard, focus is on ${await focused(page)}`]);

    await button(/filter/i).first().click();
    await look(page, 'menu-filters');
    await escape();
    await button('Relations').click();
    await dialog.waitFor();
    await look(page, 'dialog-relations');
    await closeTo('Relations', escape, 'Relations');
    for (const [item, shot] of [['Close as', 'dialog-close'], ['Delete', 'dialog-delete']] as const) {
      await page.locator('.detail').getByRole('button', { name: 'Actions' }).click();
      if (item === 'Close as') await look(page, 'menu-actions');
      const entry = page.getByRole('menuitem', { name: new RegExp(`^${item}`) });
      if ((await entry.getAttribute('aria-disabled')) === 'true') fail(`${item} is not offered on ${specify}`);
      await entry.click();
      await dialog.waitFor();
      await look(page, shot);
      await closeTo(item, () => dialog.getByRole('button', { name: 'Cancel' }).click(), 'Actions');
    }

    const closing = async () => {
      await page.locator('.detail').getByRole('button', { name: 'Actions' }).click();
      await page.getByRole('menuitem', { name: /^Close as/ }).click();
      await dialog.waitFor();
    };
    await asks('Close as', closing, page.getByLabel('Reason', { exact: true }), {
      Cancel: () => dialog.getByRole('button', { name: 'Cancel' }).click(),
      X: () => dialog.getByRole('button', { name: 'Close', exact: true }).click(),
      Escape: escape,
    });

    await page.getByRole('tab', { name: 'Activity', exact: true }).click();
    await page.getByLabel('Comment', { exact: true }).fill('A comment');
    await lands('Add comment', () => enter(button('Add comment')), /^(Add comment|Comment)$/);
    await page.getByRole('tab', { name: 'Criteria', exact: true }).click();

    await button('Edit').click();
    await page.locator('#eb-title').waitFor();
    await oneEscape('Edit');
    // The edit sheet: X, Cancel and Escape close it, and each asks first when there is a draft.
    await button('Edit').click();
    await page.locator('#eb-title').waitFor();
    await look(page, 'sheet-edit');
    const edge = page.getByRole('separator', { name: 'Width of the edit form' });
    for (const [key, size] of [['Home', 'least'], ['End', 'most']] as const) {
      await edge.focus();
      await page.keyboard.press(key);
      await look(page, `sheet-edit-${size}`);
    }
    await edge.dblclick({ position: { x: 4, y: 300 } });
    await page.locator('#eb-title').fill('Changed');
    const x = dialog.getByRole('button', { name: 'Close', exact: true });
    if (await x.count()) {
      await x.click();
      await page.waitForTimeout(200);
      if ((await focused(page)) !== 'Keep editing') note('Edit', [`X with a draft: focus is on ${await focused(page)}, not Keep editing`]);
      await look(page, 'sheet-edit-asks');
      await button('Discard').click();
      await dialog.waitFor({ state: 'detached' });
      await button('Edit').click();
      await page.locator('#eb-title').waitFor();
      await closeTo('Edit', () => x.click(), 'Edit');
    } else {
      await escape();
      await look(page, 'sheet-edit-asks');
      await button('Discard').click();
      await dialog.waitFor({ state: 'detached' });
    }

    // Folded and unfolded, close and the fold button stay at the right end.
    const closeAt = await at(page, 'Close the bead');
    await button('Hide details').click();
    await page.waitForTimeout(200);
    await look(page, 'drawer-no-details');
    if ((await focused(page)) !== 'Show details') note('drawer', [`after Hide details, focus is on ${await focused(page)}`]);
    await page.getByRole('tooltip', { name: 'Show details' }).waitFor({ timeout: 3_000 }).catch(() => note('drawer', ['no tooltip on Show details with the keyboard focus on it']));
    await button('Show details').click();
    if ((await at(page, 'Close the bead')) !== closeAt) note('drawer', ['close moved with the details hidden']);
    await button('Collapse').click();
    await look(page, 'drawer-folded');
    await page.locator('.panelbar').getByRole('button', { name: 'Expand', exact: true }).click();

    // A bead that cannot be read: close is where it always is.
    await page.route('**/api/beads/demo-none', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"The tracker did not answer."}' }));
    await page.evaluate(() => void (location.hash = '#/board?bead=demo-none'));
    await page.getByText('demo-none could not be read.').waitFor({ timeout: 10_000 });
    await look(page, 'drawer-failed');
    await page.locator('.detail').getByRole('button', { name: /^Close/ }).click();
    await page.locator('.pagecol > .detail').waitFor({ state: 'detached' });
    // One that can be read on the second try, slowly: close is there while it loads.
    let answer = () => {};
    const held = new Promise<void>((done) => (answer = done));
    await page.route(`**/api/beads/${blocked}`, (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"The tracker did not answer."}' }));
    await page.evaluate((b) => void (location.hash = `#/board?bead=${b}`), blocked);
    await button('Retry').waitFor({ timeout: 10_000 });
    await page.unroute(`**/api/beads/${blocked}`);
    await lands('Retry', () => enter(button('Retry')), new RegExp(`^Bead ${blocked}`));
    await page.route(`**/api/beads/${build}`, (r) => held.then(() => r.continue()));
    await page.evaluate((b) => void (location.hash = `#/board?bead=${b}`), build);
    await page.getByText(`Loading ${build}`).waitFor({ timeout: 10_000 });
    await look(page, 'drawer-loading');
    if (!(await page.getByText(`Loading ${build}`).count())) note('drawer-loading', ['the bead had loaded before the look']);
    answer();
    await page.unroute(`**/api/beads/${build}`);
    await page.locator('.detail .tabbar').waitFor({ timeout: 10_000 });
    await button('Close the bead').click();
    await page.locator('.pagecol > .detail').waitFor({ state: 'detached' });

    // The queue on the Board and the chat and drawer together, with a session in both.
    await go(`#/epics?bead=${build}`);
    await page.locator('.detail').getByRole('button', { name: 'Start session', exact: true }).click();
    await page.locator('.detail .xterm').waitFor({ timeout: 30_000 });
    hostPid = readHostFile(hostFile(hostDir(s.configDir, { STRAND_DEV: '1' }, 'linux')))?.pid ?? fail('no host.json after the session started');
    await button('Workspace chat').first().click();
    await page.mouse.move(700, 300);
    const chat = page.getByRole('complementary', { name: 'Workspace chat' });
    await look(page, 'chat-idle');
    await chat.getByRole('button', { name: 'Start chat', exact: true }).click();
    await chat.locator('.xterm').waitFor({ timeout: 30_000 });
    for (const view of ['board', 'epics', 'milestones', ...SETTINGS]) {
      await go(`#/${view}?bead=${build}`);
      await look(page, `all-${view.replace('/', '-')}`);
    }
    await go(`#/board?bead=${build}`);
    await between(page, 'all-board');
    // The same with the drawer and the chat at their least and their most.
    const edges = [page.getByRole('separator', { name: 'Height of the bead drawer' }), page.getByRole('separator', { name: 'Width of the chat' })];
    for (const [key, size] of [['Home', 'least'], ['End', 'most']] as const) {
      for (const e of edges) await e.focus().then(() => page.keyboard.press(key));
      await look(page, `all-${size}`);
      await between(page, `all-${size}`);
    }
    for (const e of edges) await e.dblclick({ position: { x: 4, y: 4 } });
    // The sidebar pinned leaves the least for both.
    await page.locator('[data-slot="sidebar"]').getByRole('button', { name: 'Expand sidebar' }).click();
    for (const width of [901, 950, 1000, 1064]) {
      await page.setViewportSize({ width, height: 800 });
      await page.mouse.move(width / 2, 20);
      for (const key of ['Home', 'End']) {
        await edges[1]!.focus();
        await page.keyboard.press(key);
        await page.waitForTimeout(400);
        const what = `all-pinned-${width}-${key}`;
        note(what, await measured(page));
        if (process.env.STRAND_E2E_SHOTS) await page.screenshot({ path: path.join(process.env.STRAND_E2E_SHOTS, `${what}.png`) });
        for (const tab of ['Criteria', 'Files', 'Diff', 'Session', 'Story']) {
          const t = page.getByRole('tab', { name: tab, exact: true });
          await t.click({ timeout: 2_000 }).catch(() => undefined);
          if ((await t.getAttribute('aria-selected')) !== 'true') note(what, [`a click on ${tab} does not reach it`]);
        }
      }
    }
    await page.setViewportSize(WIDE);
    await edges[1]!.dblclick({ position: { x: 4, y: 4 } });
    await page.locator('[data-slot="sidebar"]').getByRole('button', { name: 'Collapse sidebar' }).click();
    await page.mouse.move(700, 300);
    // Windows draws its window buttons over the right end of the header: the controls still fit.
    await page.setViewportSize(SIZES[1][1]);
    const caption = await page.addStyleTag({ content: '.appbar { padding-right: 150px !important; }' });
    const over = await page.locator('.appbar').evaluate((e) => ({ wide: e.scrollWidth - e.clientWidth, right: innerWidth - 150 - [...e.querySelectorAll('button')].at(-1)!.getBoundingClientRect().right }));
    if (over.wide > 0 || over.right < -1) note('header with window buttons narrow', [`it does not fit: ${JSON.stringify(over)}`]);
    await caption.evaluate((e) => (e as Element).remove());
    await page.setViewportSize(WIDE);

    await button(/^Sessions/).click();
    await page.waitForTimeout(300);
    await look(page, 'menu-sessions');
    await escape();
    await lands('Stop in the chat', () => enter(chat.getByRole('button', { name: 'Stop', exact: true })), /^Start chat$/);
    await chat.getByRole('button', { name: 'Release', exact: true }).waitFor({ timeout: 20_000 });
    await go(`#/epics?bead=${specify}`);
    await look(page, 'all-stopped');
    // Start, then Release, in both panes.
    for (const pane of ['.detail .session', '.chatpane']) {
      const names = (await page.locator(`${pane} button`).allTextContents()).map((t) => t.trim());
      const [start, release] = [names.findIndex((n) => n.startsWith('Start')), names.indexOf('Release')];
      if (start < 0 || release < start) note(pane, [`the buttons read ${names.filter(Boolean).join(', ')}`]);
    }
    // With a live session: Stop, then Release. Each gives the focus to what takes its place.
    const session = page.locator('.detail .session');
    const inRow = async () => (await session.getByRole('button').allTextContents()).map((t) => t.trim());
    await session.getByRole('button', { name: 'Start session', exact: true }).click();
    await session.locator('.xterm').waitFor({ timeout: 30_000 });
    await session.getByRole('button', { name: 'Stop', exact: true }).waitFor();
    if (!/^Stop,Release/.test((await inRow()).join())) note('live session', [`the buttons read ${(await inRow()).join(', ')}`]);
    await lands('Stop', () => enter(session.getByRole('button', { name: 'Stop', exact: true })), /^Start session$/);
    // A stopped session may take a moment to be over for the tracker, which Release waits for.
    await until('Release', 20_000, async () => ((await session.getByRole('button', { name: 'Release' }).isEnabled()) ? true : undefined));
    await slowReads(page, `**/api/beads/${specify}`, 7_000);
    await lands('Release', () => enter(session.getByRole('button', { name: 'Release' })), /^Start (specifying|session)$/);
    if (await session.getByRole('button', { name: 'Release', exact: true }).count()) note('Release', ['it can be pressed again before the bead is read']);
    // F6 still goes round the three.
    await page.locator('.panelbar').getByRole('button', { name: 'Close the bead' }).focus();
    const panes: string[] = [];
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('F6');
      panes.push(await page.evaluate(() => { const a = document.activeElement!; return a.closest('.chatpane') ? 'chat' : a.closest('.pagecol > .detail') ? 'drawer' : 'page'; }));
    }
    if (panes.join() !== 'chat,page,drawer') note('F6', [`goes ${panes.join()}`]);
    await chat.getByRole('button', { name: 'Close the chat panel' }).click();
    await page.getByRole('button', { name: 'Close the bead' }).click();

    await go('#/epics');
    const ticks = page.getByRole('checkbox', { name: /^Queue / });
    const n = Math.min(4, await ticks.count());
    for (let i = 0; i < n; i++) await ticks.nth(i).click();
    await look(page, 'epics-ticked');
    await button(/^Queue \d+ beads?$/).click();
    await go('#/board');
    const queued = page.locator('[aria-label^="Queue controls for "]');
    await until('a queued bead on the Board', 10_000, async () => ((await queued.count()) ? true : undefined)).catch(() => note('board', ['no bead stayed queued, so its controls were not checked']));
    await look(page, 'board-queue');
    const queue = async () => (await queued.evaluateAll((all) => all.map((e) => e.getAttribute('aria-label')!.replace('Queue controls for ', ''))));
    const order = await queue();
    if (order.length < 2) note('board', ['fewer than two beads queued, so moving was not checked']);
    else {
      // Last already after one press when there are two: the other arrow takes the focus.
      await lands('Move down', () => enter(button(`Move ${order[0]} down`)), new RegExp(`^Move ${order[0]} (up|down)$`));
      if ((await queue())[1] !== order[0]) note('Move down', [`the queue is ${(await queue()).join(', ')}`]);
      const [first, second] = await queue();
      await lands('Remove from the queue', () => enter(button(`Remove ${first} from the queue`)), new RegExp(`^Remove ${second} from the queue$`));
    }
    await go('#/milestones');
    const removes = page.getByRole('button', { name: /^Remove .* from the milestone$/ });
    await lands('Remove from the milestone', () => enter(removes.first()), /^Remove .* from the milestone$/);
    while ((await removes.count()) > 1) {
      const had = await removes.count();
      await removes.first().click();
      await until('one row fewer', 10_000, async () => ((await removes.count()) < had ? true : undefined));
      await page.waitForTimeout(500);
    }
    await lands('Remove the last from the milestone', () => enter(removes.first()), /^Add beads$/);

    // The error line over the page.
    await page.route('**/api/epics', (r) => r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"The tracker did not answer."}' }));
    await go('#/epics').catch(() => undefined);
    await button('Dismiss').waitFor({ timeout: 10_000 });
    await look(page, 'error-line');

    if (wrong.size) fail(`${wrong.size} controls are out of place:\n${[...wrong].join('\n')}`);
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
  console.log('PASS: icons and controls are where the placement guide says');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
