/**
 * End-to-end check (Linux): the hover over a bead, which says the start of its story and its epic, in every view.
 *
 *   npm run test:hover           (builds the UI first)
 *   node scripts/e2e/hover.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded and, beside it, beads made in one go
 * with `bd import`: some with hard texts, and enough to fill the Board. Prints the size of what the hovers need and how
 * long the full Board takes to draw. Set STRAND_E2E_SHOTS to a folder to keep screenshots in every theme, wide and
 * narrow. Needs a display, bd on PATH and git. The sandbox is removed on a pass and kept on a failure.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { ROOT, api, fail, launchApp, quitApp, run, sandbox, stopHost, until, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 480 };
const THEMES = { light: '', dark: 'dark', contrast: 'dark contrast' } as const;
type Theme = keyof typeof THEMES;
/** A quarter of them are closed, which the Board hides. */
const MANY = 400;
const SHOWN = 300;

const setTheme = (page: Page, theme: Theme) =>
  page.evaluate((on) => {
    for (const c of ['dark', 'contrast']) document.documentElement.classList.toggle(c, on.split(' ').includes(c));
  }, THEMES[theme]);

const same = (what: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};

type Extra = { type?: string; status?: string; story?: string; parent?: string; labels?: string[]; blockedBy?: string[]; related?: string[]; priority?: number };
const row = (id: string, title: string, o: Extra = {}) => ({
  id, title, issue_type: o.type ?? 'task', status: o.status ?? 'open', priority: o.priority ?? 0, labels: o.labels ?? [], ...(o.story ? { description: o.story } : {}),
  created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z', ...(o.status === 'closed' ? { closed_at: '2026-12-02T10:00:00Z' } : {}),
  dependencies: [...(o.parent ? [[o.parent, 'parent-child']] : []), ...(o.blockedBy ?? []).map((b) => [b, 'blocks']), ...(o.related ?? []).map((r) => [r, 'related'])].map(([on, type]) => ({ issue_id: id, depends_on_id: on, type })),
});

const LONG = '## Why\n\nAs a **buyer**, I want a [receipt](https://example.com/r) by `email`,\nso that I can claim it back from my employer at the end of each month.';
const LONG_START = 'Why As a buyer, I want a receipt by email, so that I can claim it back from my employer at the end o…';
const EPIC = 'Receipts by email, with a title that is much too long for the pill on a card';
const HTML = '<img src=x onerror="document.title=1"> not a picture';

function beads(p: string) {
  const id = (s: string) => `${p}-${s}`;
  const ms = [`milestone:${id('ms')}`];
  return [
    row(id('ms'), 'First release', { type: 'milestone', story: 'What a first customer needs.' }),
    row(id('ep'), EPIC, { type: 'epic', story: 'Every order gets a receipt.', labels: ['colour:teal', ...ms] }),
    row(id('sub'), 'Layouts', { type: 'epic', parent: id('ep') }),
    row(id('long'), 'Send the receipt', { parent: id('ep'), story: LONG, labels: ms }),
    row(id('bare'), 'Has no story', { parent: id('ep'), blockedBy: [id('long'), id('loose')], labels: ms }),
    row(id('loose'), 'Has no epic', { story: HTML, related: [id('long')] }),
    row(id('old'), 'Pick a sender', { parent: id('ep'), status: 'closed', story: 'Three were tried.' }),
    row(id('hub'), 'Linked to all kinds', { story: 'Short.', related: [id('old'), id('sub')], blockedBy: [id('long')] }),
    ...Array.from({ length: MANY }, (_, i) => row(id(`n${i}`), `Step ${i} of the plan`, { priority: 2 + (i % 3), status: i % 4 === 3 ? 'closed' : 'open', story: `Step ${i}. ${LONG.repeat(6)}`, parent: id('sub') })),
  ];
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:hover does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  let ok = false;
  let launched: Launched | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const prefix = (/\bepic=(\S+)/.exec(seeded)?.[1] ?? fail(`no epic in the seed output:\n${seeded}`)).split('-')[0]!;
    const tracker = path.join(s.ws, 'tracker');
    const file = path.join(s.box, 'beads.jsonl');
    writeFileSync(file, beads(prefix).map((b) => JSON.stringify(b)).join('\n'));
    await run('bd', ['import', file], { ...s.env, BEADS_DIR: path.join(tracker, '.beads') }, tracker);
    const id = (x: string) => `${prefix}-${x}`;

    launched = await launchApp(electron, s.env, [ROOT]);
    const { page } = launched;
    await page.setViewportSize(WIDE);
    const broke: string[] = [];
    page.on('pageerror', (e) => void broke.push(e.message));
    page.on('console', (m) => void (m.type() === 'error' && broke.push(m.text())));
    await page.getByRole('button', { name: 'Skip for now' }).click();
    await setTheme(page, 'light');

    const main = page.locator('main');
    const drawer = page.locator('.pagecol > .detail:not(.empty)');
    const dialog = page.getByRole('dialog');
    const tip = page.locator('[data-slot="tooltip-content"]');
    const card = (x: string) => page.locator(`.board [data-bead-id="${id(x)}"]`);
    const go = (h: string) => page.evaluate((v) => void (location.hash = v), h);
    const away = async () => {
      await page.mouse.move(700, 3);
      await tip.waitFor({ state: 'detached' });
      // The next one has to wait again.
      await page.waitForTimeout(350);
    };
    const parts = () => tip.evaluate((el) => (el.querySelector('p') ? [...el.querySelectorAll('p')].map((p) => p.textContent!) : [el.firstChild!.textContent!]));
    const none = async (what: string) => {
      await page.waitForTimeout(700);
      same(`${what}: hovers`, await tip.count(), 0);
    };
    /** Where the one hover is: in the window, not over what it is about, and nothing the pointer can meet. */
    const placed = async (what: string, about: Locator) => {
      const bad = await tip.evaluate((el, on) => {
        const [t, a] = [el.getBoundingClientRect(), on!.getBoundingClientRect()];
        const out: string[] = [];
        if (t.left < 0 || t.top < 0 || t.right > innerWidth || t.bottom > innerHeight) out.push(`out of the window: ${JSON.stringify(t)}`);
        if (t.left < a.right - 1 && t.right > a.left + 1 && t.top < a.bottom - 1 && t.bottom > a.top + 1) out.push(`over its bead: ${JSON.stringify([t, a])}`);
        const hit = document.elementFromPoint(t.left + t.width / 2, t.top + t.height / 2);
        if (hit?.closest('[data-radix-popper-content-wrapper]')) out.push('it takes the pointer');
        if (document.querySelectorAll('[data-slot="tooltip-content"]').length !== 1) out.push('more than one');
        return out;
      }, await about.elementHandle());
      same(`${what}: its place`, bad, []);
    };
    const over = async (what: string, l: Locator, want: string[]) => {
      await l.scrollIntoViewIfNeeded();
      await away();
      await l.hover();
      await tip.waitFor({ timeout: 5_000 }).catch(() => fail(`${what}: no hover`));
      same(what, await parts(), want);
      const native = await l.evaluate((el) => el.closest('[title]')?.getAttribute('title') ?? null);
      same(`${what}: a second, native tooltip`, native, null);
      await placed(what, l.locator('xpath=ancestor-or-self::*[@data-bead-hover][1]'));
    };
    const shot = async (name: string, how: () => Promise<unknown>) => {
      const dir = process.env.STRAND_E2E_SHOTS;
      if (!dir) return;
      mkdirSync(dir, { recursive: true });
      for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
        await page.setViewportSize(viewport);
        for (const theme of Object.keys(THEMES) as Theme[]) {
          await setTheme(page, theme);
          await how();
          await page.waitForTimeout(150);
          await page.screenshot({ path: path.join(dir, `${name}-${size}-${theme}.png`) });
        }
      }
      await setTheme(page, 'light');
      await page.setViewportSize(WIDE);
      await away();
    };
    const LONG_SAYS = [LONG_START, `Epic: ${EPIC}`];
    const starts = await until('the texts of the hovers', 20_000, async () => {
      const r = await api(page, '/api/starts');
      return r.text.includes(id('long')) ? r.text : undefined;
    });
    const board = (await api(page, '/api/board')).text;
    const size = `${(JSON.parse(starts) as unknown[]).length} beads: ${Math.round(starts.length / 1024)} KB of hovers, ${Math.round(board.length / 1024)} KB of board`;

    // AT-1, AT-2, AT-3, AT-6 on the Board.
    await go('#/board');
    await card('long').waitFor();
    await page.waitForTimeout(500);
    await over('a card', card('long'), LONG_SAYS);
    await over('a card with no story', card('bare'), ['No story written yet.', `Epic: ${EPIC}`]);
    await over('a card with no epic, and a story that looks like HTML', card('loose'), ['not a picture']);
    await shot('board', async () => over('a card', card('long'), LONG_SAYS));
    console.log('AT-1, AT-2, AT-3, AT-6: a card says the start of its story in plain text and the title of its epic, or that there is none');

    // The pill on the card: the epic, and only that. Back on the card, the story.
    const pill = card('long').locator('[data-hover-text]');
    await over('the pill of the epic', pill, [`Epic ${id('ep')} ${EPIC}`]);
    await card('long').getByText('Send the receipt').hover();
    same('back on the card', await parts(), LONG_SAYS);
    await pill.hover();
    same('and on the pill', [await parts(), await tip.count()], [[`Epic ${id('ep')} ${EPIC}`], 1]);

    // Parts with a hint of their own: the light has a tooltip, "CI unknown" a title. Only that shows.
    for (const [what, part, says] of [['the light', page.locator('.board [data-light]').first(), ['Session live']], ['CI unknown', page.locator('.board [title^="Strand could not read CI"]').first(), []]] as const) {
      await away();
      await part.hover();
      await page.waitForTimeout(900);
      same(what, await tip.evaluateAll((els) => els.map((el) => el.firstChild!.textContent)), says);
    }
    await page.locator('.board [data-bead-id]').filter({ hasText: 'CI unknown' }).locator('[data-slot="card"] > div').nth(1).hover();
    await tip.waitFor({ timeout: 3_000 }).catch(() => fail('no hover on the card after a part of it'));
    await away();

    // A wait before the first, none before the next, and nothing for a pointer that only crosses.
    await away();
    await card('long').hover();
    await page.waitForTimeout(200);
    same('after 200 ms', await tip.count(), 0);
    await tip.waitFor();
    await card('loose').hover();
    await page.waitForTimeout(60);
    same('the next bead', [await tip.count(), await parts()], [1, ['not a picture']]);
    await away();
    for (const x of ['long', 'bare', 'loose', 'hub']) {
      await card(x).hover();
      await page.waitForTimeout(80);
      same('crossing', await tip.count(), 0);
    }
    console.log('one hover at a time, after a wait, and at once on the next bead');

    // AT-4: it takes no press and no drag, also not of the card it lies over.
    await over('a card', card('loose'), ['not a picture']);
    const under = await tip.evaluate((el) => {
      const t = el.getBoundingClientRect();
      for (let y = t.top + 4; y < t.bottom; y += 4) {
        const hit = document.elementFromPoint(t.left + t.width / 2, y)?.closest<HTMLElement>('[data-bead-id]');
        if (hit) return { id: hit.dataset.beadId!, x: t.left + t.width / 2, y };
      }
      return null;
    });
    if (!under) fail('the hover lies over no card, so the check says nothing');
    await page.mouse.click(under.x, under.y);
    await drawer.waitFor();
    same('a press on the card under the hover', await page.evaluate(() => location.hash), `#/board?bead=${under.id}`);
    await none('after a press');
    await page.getByRole('button', { name: 'Close the bead' }).click();
    await drawer.waitFor({ state: 'detached' });
    await none('after the drawer closed and the focus came back');

    await page.evaluate(() => {
      const w = window as unknown as { drags: string[] };
      w.drags = [];
      for (const k of ['dragstart', 'dragend']) document.addEventListener(k, (e) => void w.drags.push(`${k} ${(e.target as HTMLElement).dataset.beadId}`));
    });
    await over('a card', card('loose'), ['not a picture']);
    const from = (await card('loose').boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(from.x + 60, from.y + 60, { steps: 5 });
    await page.mouse.move(from.x + 70, from.y + 120, { steps: 5 });
    await none('while a card is dragged');
    await page.mouse.up();
    same('the drag', await page.evaluate(() => (window as unknown as { drags: string[] }).drags), [`dragstart ${id('loose')}`, `dragend ${id('loose')}`]);
    // Held, not moved.
    await away();
    await card('long').hover();
    await page.mouse.down();
    await none('while a card is held');
    await page.mouse.move(3, 300);
    await page.mouse.up();
    if (await drawer.count()) await page.getByRole('button', { name: 'Close the bead' }).click();

    await over('a card', card('long'), LONG_SAYS);
    await page.mouse.wheel(0, 40);
    await tip.waitFor({ state: 'detached', timeout: 1_000 }).catch(() => fail('a scroll leaves the hover open'));
    await page.mouse.wheel(0, -400);
    // A finger opens nothing.
    await away();
    await card('long').evaluate((el) => {
      for (const k of ['pointerdown', 'pointermove', 'pointerup', 'pointerout']) el.dispatchEvent(new PointerEvent(k, { bubbles: true, pointerType: 'touch' }));
      el.focus();
    });
    await none('a touch');
    console.log('AT-4: a press, a drag, a scroll and a touch: nothing is blocked, and the hover goes');

    // At every edge of the window.
    for (const viewport of [WIDE, NARROW]) {
      await page.setViewportSize(viewport);
      await page.waitForTimeout(300);
      const seen = await page.locator('.board [data-bead-id]').evaluateAll((els) =>
        els.flatMap((el) => {
          const b = el.getBoundingClientRect();
          const room = el.closest('.board')!.getBoundingClientRect();
          const [x, y] = [Math.min(Math.max(b.left + b.width / 2, room.left + 2), room.right - 2), Math.min(Math.max(b.top + 8, room.top + 2), Math.min(room.bottom, innerHeight) - 2)];
          return document.elementFromPoint(x, y)?.closest('[data-bead-id]') === el ? [{ id: (el as HTMLElement).dataset.beadId!, x, y }] : [];
        }),
      );
      const ends = [...seen].sort((a, b) => a.y - b.y);
      const some = [...new Set([...ends.slice(0, 7), ...ends.slice(-7), ...[...seen].sort((a, b) => a.x - b.x).slice(0, 2), ...[...seen].sort((a, b) => b.x - a.x).slice(0, 2)])];
      if (some.length < 2) fail(`only ${some.length} cards in view`);
      for (const at of some) {
        await page.mouse.move(at.x, at.y);
        await tip.waitFor({ timeout: 3_000 }).catch(() => fail(`no hover on ${at.id} at ${at.x}, ${at.y}`));
        await page.waitForTimeout(40);
        await placed(`${at.id} in ${viewport.width}x${viewport.height}`, page.locator(`.board [data-bead-id="${at.id}"]`));
      }
    }
    await page.setViewportSize(WIDE);
    await away();
    console.log('it stays in the window at every edge, wide and narrow, and never lies over its own bead');

    // AT-4: the keyboard.
    const tabTo = async (l: Locator) => {
      await l.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
    };
    const described = () =>
      page.evaluate(() => {
        const el = document.getElementById(document.activeElement?.getAttribute('aria-describedby') ?? '');
        return el ? { role: el.getAttribute('role'), says: [...el.querySelectorAll('p')].map((p) => p.textContent) } : null;
      });
    await go(`#/board?bead=${id('hub')}`);
    await drawer.getByRole('group', { name: 'Relations', exact: true }).waitFor();
    await tabTo(card('long'));
    same('the focused card is described', await described(), { role: 'tooltip', says: LONG_SAYS });
    await placed('the focused card', card('long'));
    await page.waitForTimeout(500);
    same('it stays', await tip.count(), 1);
    await page.keyboard.press('Escape');
    await tip.waitFor({ state: 'detached', timeout: 1_000 });
    same('Escape leaves the drawer and the focus', [await drawer.count(), await page.evaluate(() => document.activeElement?.getAttribute('data-bead-id'))], [1, id('long')]);
    same('no description is left behind', await described(), null);
    // The pointer was not there, so it opens the hover again.
    await page.waitForTimeout(400);
    await card('long').hover();
    await tip.waitFor({ timeout: 3_000 }).catch(() => fail('after Tab and Escape the pointer opens nothing'));
    await away();
    // Enter right after Tab: the press closes it, however soon.
    await tabTo(card('bare'));
    same('the focus on the next card', await tip.count(), 1);
    await page.keyboard.press('Enter');
    await until('the bead of that card', 5_000, async () => ((await page.evaluate(() => location.hash)).endsWith(id('bare')) ? true : undefined));
    await none('after Tab and Enter');
    // An open menu leaves the page live. Its Escape is its own.
    await page.getByRole('button', { name: 'Close the bead' }).click();
    await drawer.waitFor({ state: 'detached' });
    await main.getByRole('button', { name: /^Status/ }).click();
    await page.getByRole('menu').waitFor();
    await card('long').hover();
    await none('with a menu open');
    await page.keyboard.press('Escape');
    await page.getByRole('menu').waitFor({ state: 'detached', timeout: 2_000 }).catch(() => fail('the menu needs a second Escape'));
    await go(`#/board?bead=${id('hub')}`);
    await drawer.getByRole('group', { name: 'Relations', exact: true }).waitFor();
    await tabTo(card('long'));
    // Card by card, also those the board has to scroll to.
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      await page.waitForTimeout(120);
      const now = await page.evaluate(() => document.activeElement?.closest('[data-bead-hover]')?.getAttribute('data-bead-hover') ?? null);
      if (now === null) continue;
      same(`hovers on ${now}`, await tip.count(), 1);
      await placed(`the focus on ${now}`, page.locator(`.board [data-bead-hover="${now}"]`));
    }
    await page.keyboard.press('Escape');
    // The drawer is closed by a key, and the focus comes back to the card of the bead: that opens nothing.
    await away();
    await page.getByRole('button', { name: 'Close the bead' }).focus();
    await page.keyboard.press('Enter');
    await drawer.waitFor({ state: 'detached' });
    same('the focus is back', await page.evaluate(() => document.activeElement?.getAttribute('data-bead-id')), id('hub'));
    await none('after that');
    await go(`#/epics/${id('ep')}`);
    await main.locator('section .epics').getByRole('heading', { name: EPIC, exact: true }).waitFor();
    console.log('AT-4: Tab shows it as the description of the link, Escape closes it and not the drawer');

    // AT-1, AT-7: Epics, the list.
    const table = main.getByRole('table');
    await over('the id in a row', table.locator(`[data-bead-id="${id('long')}"]`), ['Send the receipt', ...LONG_SAYS]);
    await over('the title in a row', table.getByText('Send the receipt'), LONG_SAYS);
    await over('a blocker with no epic', table.getByRole('link', { name: id('loose'), exact: true }), ['Has no epic', 'not a picture']);
    await over('an epic of the list', main.getByRole('navigation', { name: 'Epic list' }).locator(`[data-bead-hover="${id('ep')}"]`), [EPIC, 'Every order gets a receipt.']);
    await over('an epic under it', main.locator(`.epics a[href*="${id('sub')}"]`).last(), ['Layouts', 'No story written yet.', `Epic: ${EPIC}`]);
    await shot('epics', async () => over('a row', table.locator(`[data-bead-id="${id('long')}"]`), ['Send the receipt', ...LONG_SAYS]));

    // Add beads: the pointer shows it, and one Escape still closes the dialog.
    await main.getByRole('button', { name: 'Add beads' }).click();
    await dialog.waitFor();
    await dialog.getByRole('searchbox').fill('no epic');
    await over('a bead to add', dialog.getByText('Has no epic'), ['Has no epic', 'not a picture']);
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 2_000 }).catch(() => fail('Add beads needs a second Escape'));
    same('the hover went with it', await tip.count(), 0);
    // By the keyboard the tick itself has the description. The epic over a group has the hover too.
    await main.getByRole('button', { name: 'Add beads' }).click();
    await dialog.getByRole('searchbox').fill('Step 1 ');
    await over('the epic of a group', dialog.locator(`legend [data-bead-hover="${id('sub')}"]`), ['Layouts', 'No story written yet.', `Epic: ${EPIC}`]);
    await away();
    await dialog.getByRole('searchbox').fill('no epic');
    await tabTo(dialog.getByRole('checkbox', { name: `Add ${id('loose')}` }));
    same('the tick is described', await described(), { role: 'tooltip', says: ['Has no epic', 'not a picture'] });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 2_000 }).catch(() => fail('Add beads needs a second Escape after Tab'));

    // AT-1: Epics, the tree. It is drawn, zoomed and moved.
    await main.getByRole('radio', { name: 'Tree', exact: true }).click();
    const node = (x: string) => page.locator(`.treecanvas [data-bead-id="${id(x)}"]`);
    const TREE_SAYS = ['Send the receipt', ...LONG_SAYS];
    await node('long').waitFor();
    await over('a bead of the tree', node('long'), TREE_SAYS);
    await page.keyboard.down('Control');
    await page.mouse.wheel(0, 120);
    await page.keyboard.up('Control');
    await tip.waitFor({ state: 'detached', timeout: 1_000 }).catch(() => fail('zoom leaves the hover open'));
    await over('after the zoom', node('long'), TREE_SAYS);
    const at = (await node('long').boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(at.x + 30, at.y + 60, { steps: 6 });
    await none('while the tree is moved');
    await page.mouse.up();
    await shot('tree', async () => over('a bead of the tree', node('long'), TREE_SAYS));
    await node('ep').focus();
    for (const [key, n] of [['ArrowRight', 3], ['Home', 1]] as const) {
      for (let i = 0; i < n; i++) {
        await page.keyboard.press(key);
        await page.waitForTimeout(500);
        const now = (await page.evaluate(() => document.activeElement?.getAttribute('data-bead-id')))!;
        same(`${key} to ${now}: hovers`, await tip.count(), 1);
        if (!(await described())) fail(`${key} to ${now}: the hover is not of the bead with the focus`);
        await placed(`${key} to ${now}`, page.locator(`.treecanvas [data-bead-id="${now}"]`));
      }
    }
    await page.keyboard.press('Escape');
    await main.getByRole('radio', { name: 'List', exact: true }).click();
    console.log('AT-1, AT-7: Epics, the list and the tree, also zoomed, moved and by the arrow keys');

    // AT-1, AT-7: Milestones.
    await go(`#/milestones/${id('ms')}`);
    await main.getByRole('heading', { name: 'First release', exact: true }).waitFor();
    await over('a row of a milestone', table.locator(`[data-bead-id="${id('long')}"]`), ['Send the receipt', ...LONG_SAYS]);
    await over('the dot of its epic', table.getByRole('img', { name: `Epic ${id('ep')} ${EPIC}` }).first(), [EPIC, 'Every order gets a receipt.']);
    await over('the id of an epic in it', main.locator(`li [data-bead-id="${id('ep')}"]`), [EPIC, 'Every order gets a receipt.']);
    await over('the milestone itself', main.locator('.epics').getByRole('link', { name: id('ms'), exact: true }), ['First release', 'What a first customer needs.']);
    await shot('milestones', async () => over('the dot', table.getByRole('img', { name: `Epic ${id('ep')} ${EPIC}` }).first(), [EPIC, 'Every order gets a receipt.']));
    console.log('AT-1, AT-7: Milestones, with the epic by its dot and its id');

    // AT-1: the relations in the drawer, on a page that has none of those beads.
    await go(`#/settings?bead=${id('hub')}`);
    const relations = drawer.getByRole('group', { name: 'Relations', exact: true });
    await relations.waitFor();
    const chip = (x: string) => relations.locator(`[data-bead-hover="${id(x)}"]`);
    await over('a blocker', chip('long'), ['Send the receipt', ...LONG_SAYS]);
    await over('a closed bead', chip('old'), ['Pick a sender', 'Three were tried.', `Epic: ${EPIC}`]);
    await over('a related epic', chip('sub'), ['Layouts', 'No story written yet.', `Epic: ${EPIC}`]);
    await shot('drawer', async () => over('a blocker', chip('long'), ['Send the receipt', ...LONG_SAYS]));
    // The Relations dialog: Remove is described, and one Escape closes it.
    await away();
    await drawer.getByRole('button', { name: 'Relations', exact: true }).click();
    await dialog.waitFor();
    await tabTo(dialog.getByRole('button', { name: new RegExp(`^Remove ${id('old')} from`) }));
    same('Remove is described', await described(), { role: 'tooltip', says: ['Pick a sender', 'Three were tried.', `Epic: ${EPIC}`] });
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached', timeout: 2_000 }).catch(() => fail('Relations needs a second Escape'));
    await go(`#/settings?bead=${id('long')}`);
    await over('the parent', chip('ep'), [EPIC, 'Every order gets a receipt.']);
    await over('the milestone of the bead', drawer.locator(`[data-bead-hover="${id('ms')}"]`), ['First release', 'What a first customer needs.']);
    await away();
    await page.getByRole('button', { name: 'Close the bead' }).click();
    console.log('AT-1: the relations in the drawer, also of a closed bead and an epic');

    // The milestone over a lane of the Board.
    await go('#/board');
    await main.getByText('Group by milestone').click();
    await over('the milestone of a lane', page.locator(`[data-lane] [data-bead-hover="${id('ms')}"]`), ['First release', 'What a first customer needs.']);
    await away();
    await main.getByText('Group by milestone').click();

    // A contrast theme of Windows drops the fill: there is a border.
    await go('#/board');
    await card('long').waitFor();
    await page.emulateMedia({ forcedColors: 'active' });
    await over('forced colours', card('long'), LONG_SAYS);
    same('its border', await tip.evaluate((el) => `${getComputedStyle(el).borderTopStyle} ${getComputedStyle(el).borderTopWidth}`), 'solid 1px');
    const dir = process.env.STRAND_E2E_SHOTS;
    if (dir) await page.screenshot({ path: path.join(dir, 'board-forced.png') });
    await page.emulateMedia({ forcedColors: null });
    await away();

    const cards = await page.locator('.board [data-bead-id]').count();
    if (cards < SHOWN) fail(`${cards} cards on the board`);
    await go('#/settings');
    await main.locator('.board').waitFor({ state: 'detached' });
    const drawn = await page.evaluate(async (n) => {
      const from = performance.now();
      location.hash = '#/board';
      while (document.querySelectorAll('.board [data-bead-id]').length < n) await new Promise((r) => requestAnimationFrame(r));
      return Math.round(performance.now() - from);
    }, SHOWN);
    console.log(`${size}; ${cards} cards drawn in ${drawn} ms`);

    same('errors on the page', broke, []);
    same('the title of the window', (await page.title()) === '1', false);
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
  console.log('PASS: the hover over a bead');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
