/**
 * End-to-end check (Linux): the colour of an epic, chosen in the app, and the pill and the edge it gives a board card.
 *
 *   npm run test:colour           (builds the UI first)
 *   node scripts/e2e/colour.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded, and an epic of every colour beside
 * it. Looks are read as computed styles and compared with the theme's tokens. What a form wrote is read back from the tracker with bd. Set STRAND_E2E_SHOTS
 * to a folder to keep screenshots in every theme, wide and narrow. Needs a display, bd on PATH and git. The sandbox is
 * removed on a pass and kept on a failure.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { EPIC_COLOURS, colourName } from '../../src/core/epic-colour.ts';
import { ROOT, expectWindowFit, fail, launchApp, quitApp, run, sandbox, stopHost, until, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };
const THEMES = { light: '', dark: 'dark', contrast: 'dark contrast' } as const;
type Theme = keyof typeof THEMES;

type Row = { id: string; title: string; labels?: string[] };

const setTheme = (page: Page, theme: Theme) =>
  page.evaluate((on) => {
    for (const c of ['dark', 'contrast']) document.documentElement.classList.toggle(c, on.split(' ').includes(c));
  }, THEMES[theme]);

async function shot(page: Page, name: string, inView?: Locator): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
    await page.setViewportSize(viewport);
    for (const theme of Object.keys(THEMES) as Theme[]) {
      await setTheme(page, theme);
      await inView?.scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(dir, `${name}-${size}-${theme}.png`) });
    }
  }
  await setTheme(page, 'light');
  await page.setViewportSize(WIDE);
}

const same = (what: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};

/** The background as it is painted, once its transition has ended. */
const painted = async (l: Locator): Promise<string> => {
  await l.waitFor({ state: 'attached' });
  return l.evaluate(async (el) => {
    await Promise.all(el.getAnimations().map((a) => a.finished.catch(() => undefined)));
    return getComputedStyle(el).backgroundColor;
  });
};
/** What a theme token comes to in the theme on screen. */
const token = (page: Page, name: string) =>
  page.evaluate((n) => {
    const el = document.body.appendChild(document.createElement('i'));
    el.style.background = `var(${n})`;
    const c = getComputedStyle(el).backgroundColor;
    el.remove();
    return c;
  }, name);

/** A tint of a token, as Tailwind writes it. */
const some = (name: string, percent: number) => `color-mix(in oklab, var(--${name}) ${percent}%, transparent)`;
/** A pill's background, text and border. */
type Look = [background: string, text: string, border: string];
const tinted = (name: string): Look => [some(name, 10), `var(--${name})`, some(name, 30)];
/** The look of each pill of a card but the epic's, from the tokens. The card had these before a fill was tried (ADR 0050) and has them again (ADR 0052). */
const PILLS = (theme: Theme): Record<string, Look> => {
  const [muted, red]: Look[] = [['transparent', 'var(--muted-foreground)', 'var(--border)'], [some('destructive', theme === 'light' ? 10 : 20), 'var(--destructive)', 'transparent']];
  return {
    P0: ['var(--destructive)', 'var(--background)', 'transparent'], P1: red!, P2: tinted('warning'), P3: muted!,
    Task: muted!, Feature: muted!, Bug: muted!,
    Ready: tinted('success'), 'In progress': tinted('info'), Blocked: red!,
  };
};

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:colour does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  let ok = false;
  let launched: Launched | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const seed = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const [epic, bug, build] = [seed('epic'), seed('bug'), seed('build')];
    const tracker = path.join(s.ws, 'tracker');
    const bd = (...a: string[]) => run('bd', a, { ...s.env, BEADS_DIR: path.join(tracker, '.beads') }, tracker);
    const bdNew = async (title: string, type: string, ...more: string[]) => (JSON.parse(await bd('create', `--title=${title}`, '-t', type, '--json', ...more)) as Row).id;
    const rows = async () => JSON.parse(await bd('list', '--all', '--limit', '0', '--json')) as Row[];
    const colours = async (id: string) => ((await rows()).find((r) => r.id === id)?.labels ?? []).filter((l) => l.startsWith('colour:'));
    const ms = await bdNew('First release', 'milestone');
    /** The bead of each epic, and the token each epic must take. */
    const beads: { id: string; epic: string; title: string; n: number; cards: Record<string, string> }[] = [];
    for (const [i, c] of EPIC_COLOURS.entries()) {
      const title = c === 'yellow' ? 'Work in yellow, with a title that is far too long for a card' : `Work in ${c}`;
      const e = await bdNew(title, 'epic', '-p', '3', '-l', `colour:${c}`);
      // Every pill, spread over the colours by priority: P0 to P3, ready, blocked, on hold.
      const id = await bdNew(`A bead under the ${c} epic`, 'task', '-p', String(i % 4), '--parent', e, '--no-inherit-labels', '-l', `milestone:${ms}`);
      const claimed = await bdNew(`One in progress under ${c}`, 'feature', '-p', String((i + 1) % 4), '--parent', e, '--no-inherit-labels');
      await bd('update', claimed, '--claim');
      const waits = await bdNew(`One that waits under ${c}`, 'bug', '-p', String((i + 2) % 4), '--parent', e, '--no-inherit-labels');
      await bd('dep', 'add', waits, id);
      beads.push({ id, epic: e, title, n: i + 1, cards: { ready: id, claimed, waiting: waits } });
    }
    const loose = await bdNew('A bead with no epic', 'task');
    const feature = await bdNew('A feature with a bead', 'feature');
    const under = await bdNew('A bead under a feature', 'task', '--parent', feature);

    launched = await launchApp(electron, s.env, [ROOT]);
    const { page } = launched;
    await page.setViewportSize(WIDE);
    const broke: string[] = [];
    page.on('pageerror', (e) => void broke.push(e.message));
    await page.getByRole('button', { name: 'Skip for now' }).click();
    // The pointer is where a card comes, and a card under it has another ring.
    await page.mouse.move(0, 0);
    await setTheme(page, 'light');

    const main = page.locator('main');
    const dialog = page.getByRole('dialog');
    const go = (h: string) => page.evaluate((x) => void (location.hash = x), h);
    const link = (id: string) => page.locator(`.board [data-bead-id="${id}"]`);
    const card = (id: string) => link(id).locator('[data-slot="card"]');
    const drawer = page.locator('.pagecol > .detail:not(.empty)');
    const choice = (name: string) => dialog.getByRole('group', { name: 'Colour' }).or(dialog.getByRole('radiogroup', { name: 'Colour' })).getByRole('radio', { name, exact: true });
    const save = async () => {
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      await dialog.waitFor({ state: 'detached', timeout: 30_000 });
    };

    const edge = (id: string) => card(id).locator('[data-epic-edge]');
    /** The pill with the parent of the bead: its epic's title, or the id of a parent that is no epic. */
    const parentPill = (id: string) => card(id).locator('[data-variant]').filter({ hasText: '⤴' });

    // AT-1, AT-2, AT-3: the card is plain, whatever its epic. Only the edge and one pill have the colour.
    await go('#/board');
    await card(loose).waitFor();
    for (const theme of Object.keys(THEMES) as Theme[]) {
      await setTheme(page, theme);
      await painted(card(loose));
      const looks = PILLS(theme);
      /** What is on the card that is not as the tokens say. */
      const wrong = (id: string, left: number) =>
        card(id).evaluate((el, { looks, left }) => {
          const out: string[] = [];
          const ref = document.body.appendChild(document.createElement('i'));
          const as = (css: string) => ((ref.style.cssText = css), getComputedStyle(ref));
          const check = (what: string, got: string, want: string) => void (got !== want && out.push(`${what}: ${got}, not ${want}`));
          const own = getComputedStyle(el);
          const shadow = as('box-shadow: 0 0 0 1px color-mix(in oklab, var(--foreground) 10%, transparent)').boxShadow;
          check('background', own.backgroundColor, as('background: var(--card)').backgroundColor);
          check('text', own.color, as('color: var(--card-foreground)').color);
          // Tailwind lists shadows that are not there too, as transparent.
          check('ring', own.boxShadow.split(/, (?=[a-z]+\()/).filter((x) => !x.startsWith('rgba(0, 0, 0, 0)')).join(), shadow);
          check('border', own.borderWidth, '0px');
          check('padding', own.padding, as(`padding: 8px 10px 8px ${left}px`).padding);
          const [ids, title] = [...el.children].filter((c) => !c.hasAttribute('data-epic-edge'));
          check('id', getComputedStyle(ids!).color, as('color: var(--muted-foreground)').color);
          check('title', getComputedStyle(title!).color, as('color: var(--card-foreground)').color);
          const pills = [...el.querySelectorAll('[data-variant]')].filter((p) => !p.textContent!.startsWith('⤴'));
          if (pills.length < 3) out.push(`${pills.length} pills`);
          for (const p of pills) {
            const look = looks[p.textContent!];
            if (!look) { out.push(`a pill "${p.textContent}"`); continue; }
            const [got, want] = [getComputedStyle(p), as(`background: ${look[0]}; color: ${look[1]}; border: 1px solid ${look[2]}`)];
            for (const k of ['backgroundColor', 'color', 'borderTopColor', 'borderTopWidth'] as const) check(`${p.textContent} ${k}`, got[k], want[k]);
          }
          ref.remove();
          return out;
        }, { looks, left });
      const seen = new Set<string>();
      for (const b of beads) {
        for (const [what, id] of Object.entries(b.cards)) same(`${theme}: the ${what} card of ${b.title}`, await wrong(id, 14), []);
        const colour = await token(page, `--epic-${b.n}`);
        same(`${theme}: the edge and the pill of ${b.title}`, [await painted(edge(b.id)), await painted(parentPill(b.id))], [colour, colour]);
        same(`${theme}: the text of that pill`, await parentPill(b.id).evaluate((el) => getComputedStyle(el).color), await token(page, '--epic-foreground'));
        seen.add(colour);
      }
      same(`${theme}: different colours`, seen.size, EPIC_COLOURS.length);
      for (const [what, id, pills] of [['no epic', loose, []], ['a parent that is no epic', under, [`⤴ ${feature}`]]] as const) {
        same(`${theme}: the card with ${what}`, await wrong(id, 10), []);
        same(`${theme}: its edge and parent pill`, [await edge(id).count(), await parentPill(id).allTextContents()], [0, pills]);
      }
      same(`${theme}: the pill of that parent`, await painted(parentPill(under)), await token(page, '--secondary'));
    }
    await setTheme(page, 'light');
    // A title too long for the pill is cut, and the pill stays in the card.
    const long = beads[EPIC_COLOURS.indexOf('yellow')]!;
    const cut = await parentPill(long.id).evaluate((el) => {
      const [text, room, on] = [el.firstElementChild!, el.getBoundingClientRect(), el.closest('[data-slot="card"]')!.getBoundingClientRect()];
      return { cut: text.scrollWidth > text.clientWidth, dots: getComputedStyle(text).textOverflow, inside: room.right <= on.right && room.height === 20 };
    });
    same('a long title', cut, { cut: true, dots: 'ellipsis', inside: true });
    console.log('AT-1, AT-2, AT-3: in three themes the cards are plain, with the edge and one pill in the colour of the epic; one with no epic has neither');

    // AT-4: the states of a card.
    const first = beads[0]!;
    const style = (l: Locator, k: 'boxShadow' | 'outlineStyle' | 'outlineColor' | 'borderLeftStyle') => l.evaluate((el, p) => getComputedStyle(el)[p], k);
    await page.mouse.move(0, 0);
    const rest = await style(card(first.id), 'boxShadow');
    await card(first.id).hover();
    await until('the hover ring', 5_000, async () => ((await style(card(first.id), 'boxShadow')) !== rest ? true : undefined));
    await shot(page, 'board');
    await link(first.id).focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');
    same('the focused card', await page.evaluate(() => document.activeElement?.getAttribute('data-bead-id')), first.id);
    same('its outline', [await style(link(first.id), 'outlineStyle'), await style(link(first.id), 'outlineColor')], ['solid', await token(page, '--foreground')]);
    await shot(page, 'board-focus');
    // Windows' contrast themes drop the fill of the pill: it has a border and its text, the edge keeps the colour, and the card gets a border.
    await page.emulateMedia({ forcedColors: 'active' });
    same('forced colours: the edge', await painted(edge(first.id)), await token(page, `--epic-${first.n}`).then(async () => page.evaluate((n) => {
      const el = document.body.appendChild(document.createElement('i'));
      el.style.cssText = `forced-color-adjust: none; background: var(--epic-${n})`;
      const c = getComputedStyle(el).backgroundColor;
      el.remove();
      return c;
    }, first.n)));
    same('forced colours: the border', await style(card(first.id), 'borderLeftStyle'), 'solid');
    const forced = await parentPill(first.id).evaluate((el) => {
      const c = getComputedStyle(el);
      return { border: `${c.borderTopStyle} ${c.borderTopWidth}`, shows: c.borderTopColor === c.color, plain: c.backgroundColor === getComputedStyle(el.closest('[data-slot="card"]')!).backgroundColor, says: el.textContent };
    });
    same('forced colours: the pill', forced, { border: 'solid 1px', shows: true, plain: true, says: `⤴ ${first.title}` });
    await shot(page, 'board-forced');
    await page.emulateMedia({ forcedColors: null });
    console.log('AT-4: hover and focus show on a card, and forced colours keep the edge, a border and the pill');

    // AT-2: the epic is named in full under the pointer.
    for (const b of [first, long]) {
      await page.mouse.move(0, 0);
      // A scroll closes a tooltip, so it comes first.
      await parentPill(b.id).scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await parentPill(b.id).hover();
      await page.getByRole('tooltip').filter({ hasText: `Epic ${b.epic} ${b.title}` }).waitFor({ state: 'attached' });
      same('the pill', await parentPill(b.id).textContent(), `⤴ ${b.title}`);
    }
    await shot(page, 'board-epic-name');
    await page.mouse.move(0, 0);
    console.log('AT-2: the pill says the title of the epic, cut when it is long, and its tooltip the id and the whole title');

    // AT-5: picked, changed and set back to automatic where the epic is edited.
    const page_ = async (id: string, title: string) => {
      await go(`#/epics/${id}`);
      await main.locator('section .epics').getByRole('heading', { name: title, exact: true }).waitFor();
    };
    const listEdge = (id: string) => main.locator(`nav[aria-label="Epic list"] [data-epic-edge="${id}"]`);
    const DEMO = 'Orders export v2';
    await page_(epic, DEMO);
    const automatic = await painted(listEdge(epic));
    const edit = async () => {
      await main.locator('section .epics').getByRole('button', { name: 'Edit', exact: true }).click();
      await page.locator('#eb-title').waitFor();
    };
    await edit();
    same('the choices', await dialog.getByRole('radio').allTextContents(), ['Automatic', ...EPIC_COLOURS.map(colourName)]);
    same('no choice yet', await choice('Automatic').getAttribute('aria-checked'), 'true');
    await choice('Automatic').scrollIntoViewIfNeeded();
    // By keys: the arrows move among the colours, Space picks one.
    await choice('Automatic').focus();
    for (const c of EPIC_COLOURS.slice(0, EPIC_COLOURS.indexOf('purple') + 1)) {
      await page.keyboard.press('ArrowRight');
      await until(`the focus on ${c}`, 5_000, () => page.evaluate((n) => (document.activeElement?.textContent === n ? true : undefined), colourName(c)));
    }
    await page.keyboard.press('Space');
    same('picked by keys', await choice('Purple').getAttribute('aria-checked'), 'true');
    await shot(page, 'edit-epic');
    await save();
    same('the label after a pick', await colours(epic), ['colour:purple']);
    await edit();
    same('the form has it', await choice('Purple').getAttribute('aria-checked'), 'true');
    await choice('Teal').click();
    await save();
    same('the label after a change', await colours(epic), ['colour:teal']);

    // AT-5: every place has that colour.
    const teal = `--epic-${EPIC_COLOURS.indexOf('teal') + 1}`;
    const dot = (where: Locator, id: string) => where.locator(`[data-epic-dot="${id}"]`);
    const everywhere = async (what: string, want: string) => {
      await page_(epic, DEMO);
      await until(`${what}: the Epics list`, 20_000, async () => ((await painted(listEdge(epic))) === want ? true : undefined));
      const got: Record<string, string> = { 'the heading of Epics': await painted(dot(main.locator('section .epics'), epic).first()) };
      await go('#/board');
      await until(`${what}: the board`, 20_000, async () => ((await painted(parentPill(bug))) === want ? true : undefined));
      got['the edge of a card'] = await painted(edge(bug));
      await main.locator('select[id$="-epic"]').selectOption(epic);
      same('the filter names the epic', (await main.locator('select[id$="-epic"] option:checked').textContent())!, `${epic} ${DEMO}`);
      got['the filter'] = await painted(dot(main.locator('.vtools'), epic));
      await shot(page, `filter-${what}`);
      await main.locator('select[id$="-epic"]').selectOption('');
      await go(`#/board?bead=${bug}`);
      await drawer.getByRole('group', { name: 'Parent', exact: true }).getByText(DEMO).waitFor();
      got['the parent in the drawer'] = await painted(dot(drawer, epic));
      await go(`#/board?bead=${epic}`);
      await page.locator(`section.detail[aria-label^="Bead ${epic}:"]`).waitFor();
      got["the epic's own drawer"] = await painted(dot(drawer, epic));
      await go(`#/milestones/${ms}`);
      await drawer.waitFor({ state: 'detached' });
      await main.locator('section .epics').getByRole('button', { name: 'Add beads' }).click();
      got['Add beads'] = await painted(dot(dialog, epic));
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached' });
      for (const [k, v] of Object.entries(got)) same(`${what}: ${k}`, v, want);
    };
    await everywhere('chosen', await token(page, teal));
    const bead = main.getByRole('img', { name: `Epic ${first.epic} ${first.title}` });
    same('a row of a milestone', await painted(dot(bead, first.epic)), await token(page, `--epic-${first.n}`));
    await bead.hover();
    await page.getByRole('tooltip').filter({ hasText: first.title }).waitFor({ state: 'attached' });
    await shot(page, 'milestone');
    await go(`#/milestones/${ms}?bead=${bug}`);
    await drawer.getByRole('group', { name: 'Parent', exact: true }).waitFor();
    await page.mouse.move(0, 0);
    await shot(page, 'drawer');
    await go(`#/epics?bead=${epic}`);
    await dot(drawer, epic).waitFor();
    await shot(page, 'epics');

    await page_(epic, DEMO);
    await edit();
    await choice('Automatic').click();
    await save();
    same('no label for automatic', await colours(epic), []);
    await everywhere('automatic', automatic);
    console.log('AT-5: a colour is picked, changed and taken back in Edit; the Board, filter, Epics, Milestones, Add beads and the drawer all have it');

    // AT-5: a value written by something else.
    await bd('update', epic, '--add-label=colour:mauve);display:none');
    await go('#/board');
    await page.reload();
    same('an unknown colour is automatic', await painted(edge(bug)), automatic);
    await card(build).waitFor();

    // AT-5: a new epic, and a new bead that turns into one.
    await go('#/epics');
    await main.getByRole('button', { name: 'New epic' }).click();
    await dialog.locator('#nb-title').fill('Made in pink');
    await choice('Pink').click();
    await shot(page, 'new-epic');
    await dialog.getByRole('button', { name: 'Create' }).click();
    const pink = await until('the new epic', 30_000, async () => (await rows()).find((r) => r.title === 'Made in pink')?.id);
    same('the label of the new epic', await colours(pink), ['colour:pink']);
    await page.getByRole('button', { name: '+ New bead' }).click();
    await dialog.locator('#nb-type').waitFor();
    same('a new bead has no colour', await dialog.getByRole('radio').count(), 0);
    await dialog.locator('#nb-type').selectOption('epic');
    await choice('Automatic').waitFor();
    same('a new bead that is an epic has', await dialog.getByRole('radio').count(), EPIC_COLOURS.length + 1);
    await page.keyboard.press('Escape');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Discard' }).click();
    // By id: the form has no role while the question is over it.
    await page.locator('#nb-title').waitFor({ state: 'detached' });
    console.log('AT-5: New epic takes a colour');

    // A task that takes the type epic: its Edit form gets the field, and a colour label it was made with is gone.
    const task = await bdNew('Grows into an epic', 'task', '--parent', first.epic);
    same('bd gave the child the colour label of its parent', await colours(task), ['colour:red']);
    const editBead = async () => {
      await go(`#/board?bead=${task}`);
      await drawer.getByRole('button', { name: 'Edit', exact: true }).click();
      await page.locator('#eb-type').waitFor();
    };
    await editBead();
    same('a task has no colour', await dialog.getByRole('radio').count(), 0);
    await page.locator('#eb-type').selectOption('epic');
    await choice('Automatic').waitFor();
    same('nothing is chosen for it', await choice('Automatic').getAttribute('aria-checked'), 'true');
    await save();
    same('the label it was made with', await colours(task), []);
    console.log('AT-5: a task that becomes an epic can have a colour, and has none it was not given');

    // The selected card, and its room at both widths.
    await go(`#/board?bead=${beads[4]!.id}`);
    await drawer.waitFor();
    same('the selected card', await link(beads[4]!.id).getAttribute('aria-current'), 'true');
    await drawer.getByRole('group', { name: 'Parent', exact: true }).waitFor();
    await shot(page, 'board-selected', card(beads[4]!.id));
    // With no ring, the selected card and the colour chosen have a thick border.
    await page.emulateMedia({ forcedColors: 'active' });
    const border = (l: Locator) => l.evaluate((el) => getComputedStyle(el).borderTopWidth);
    same('forced colours: the border of the selected card and of another', [await border(card(beads[4]!.id)), await border(card(first.id))], ['3px', '1px']);
    await shot(page, 'selected-forced', card(beads[4]!.id));
    await go(`#/epics/${epic}`);
    await drawer.waitFor({ state: 'detached' });
    await edit();
    await until('forced colours: the border of the colour chosen', 5_000, async () => ((await border(choice('Automatic'))) === '3px' && (await border(choice('Red'))) === '1px' ? true : undefined));
    await choice('Automatic').scrollIntoViewIfNeeded();
    await shot(page, 'edit-forced', choice('Automatic'));
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await page.locator('#eb-title').waitFor({ state: 'detached' });
    await page.emulateMedia({ forcedColors: null });
    for (const viewport of [WIDE, NARROW]) {
      await page.setViewportSize(viewport);
      await expectWindowFit(page, `the board at ${viewport.width}`);
    }
    if (broke.length) fail(`the page threw: ${broke.join('; ')}`);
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
  console.log('PASS: the colour of an epic, in its form and everywhere it shows');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
