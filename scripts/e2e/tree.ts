/**
 * End-to-end check (Linux): the beads of an epic as a tree of nodes and lines, on the Epics page.
 *
 *   npm run test:tree           (builds the UI first)
 *   node scripts/e2e/tree.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded and, beside it, epics made in one go
 * with `bd import`: one with every kind of link, one with a cycle, an empty one and one of a hundred beads. Prints how
 * long the hundred take to draw, and how even a drag of them is. Set STRAND_E2E_SHOTS to a folder to keep screenshots in
 * every theme, wide and narrow. Needs a display, bd on PATH and git. The sandbox is removed on a pass and kept on a
 * failure.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { ROOT, expectWindowFit, fail, launchApp, quitApp, run, sandbox, stopHost, until, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };
const THEMES = { light: '', dark: 'dark', contrast: 'dark contrast' } as const;
type Theme = keyof typeof THEMES;
/** Wide bounds, which a slow machine of the CI keeps too. When this was written they were about 40 ms and 17 ms. */
const DRAWN_MS = 10_000;
const FRAME_MS = 150;

const setTheme = (page: Page, theme: Theme) =>
  page.evaluate((on) => {
    for (const c of ['dark', 'contrast']) document.documentElement.classList.toggle(c, on.split(' ').includes(c));
  }, THEMES[theme]);

const same = (what: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};

/* ---------- the beads ---------- */

type Extra = { type?: string; status?: string; priority?: number; labels?: string[]; parent?: string; blockedBy?: string[]; related?: string[]; parents?: string[] };
const row = (id: string, title: string, o: Extra = {}) => {
  const deps = [...(o.parent ? [[o.parent, 'parent-child']] : []), ...(o.parents ?? []).map((p) => [p, 'parent-child']), ...(o.blockedBy ?? []).map((b) => [b, 'blocks']), ...(o.related ?? []).map((r) => [r, 'related'])];
  return {
    id, title, issue_type: o.type ?? 'task', status: o.status ?? 'open', priority: o.priority ?? 2, labels: o.labels ?? [],
    created_at: '2026-12-01T10:00:00Z', updated_at: '2026-12-01T10:00:00Z', ...(o.status === 'closed' ? { closed_at: '2026-12-02T10:00:00Z' } : {}),
    dependencies: deps.map(([on, type]) => ({ issue_id: id, depends_on_id: on, type })),
  };
};
const HTML = '<img src=x onerror="document.title=1"> & a title that is far too long to fit on the two lines a bead of the tree has for it';
const BIG = 100;

function beads(p: string) {
  const id = (s: string) => `${p}-${s}`;
  const inMix = (s: string, title: string, o: Extra = {}) => row(id(s), title, { parent: id('mix'), ...o });
  const big = Array.from({ length: BIG }, (_, i) => {
    const before = i < 8 ? [] : [i - 8 + (i % 3), ...(i % 5 === 0 ? [i - 7] : [])];
    return row(id(`big${i}`), `Step ${i} of the long plan`, {
      parent: id('big'), type: ['task', 'feature', 'bug'][i % 3]!, priority: i % 4,
      // Two in three are in the chains. The others have no links.
      ...(i % 3 === 2 ? {} : { blockedBy: [...new Set(before)].filter((b) => b % 3 !== 2 && b !== i).map((b) => id(`big${b}`)) }),
      ...(i % 11 === 1 && i > 20 ? { related: [id(`big${i - 21}`)] } : {}),
    });
  });
  return [
    row(id('mix'), 'Orders export', { type: 'epic', labels: ['colour:teal'] }),
    row(id('far'), 'Billing', { type: 'epic', labels: ['colour:orange'] }),
    inMix('schema', 'Agree the schema', { priority: 1 }),
    inMix('writer', 'Write the file', { type: 'feature', status: 'in_progress', blockedBy: [id('schema')] }),
    inMix('button', 'Add the button', { type: 'feature', blockedBy: [id('writer')], related: [id('html')] }),
    inMix('docs', 'Describe it in the guide', { blockedBy: [id('writer'), id('rates'), id('json')] }),
    inMix('html', HTML, { type: 'bug', blockedBy: [id('done')] }),
    inMix('done', 'Pick a library', { type: 'spike', status: 'closed' }),
    inMix('two', 'Shared with billing', { parents: [id('far')] }),
    inMix('sub', 'Formats', { type: 'epic' }),
    row(id('csv'), 'Comma separated', { parent: id('sub') }),
    row(id('json'), 'Structured', { parent: id('sub') }),
    row(id('rates'), 'Rates per country', { parent: id('far') }),
    row(id('invoice'), 'Attach it to the invoice', { parent: id('far'), blockedBy: [id('button')] }),
    row(id('ring'), 'A knot', { type: 'epic' }),
    row(id('r1'), 'First waits for third', { parent: id('ring') }),
    row(id('r2'), 'Second waits for first', { parent: id('ring'), blockedBy: [id('r1')] }),
    row(id('r3'), 'Third waits for second', { parent: id('ring'), blockedBy: [id('r2')] }),
    row(id('empty'), 'Nothing yet', { type: 'epic' }),
    row(id('flat'), 'No order', { type: 'epic' }),
    ...['One', 'Two', 'Three'].map((t, i) => row(id(`f${i}`), t, { parent: id('flat') })),
    row(id('big'), 'The long plan', { type: 'epic', labels: ['colour:purple'] }),
    ...big,
  ];
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:tree does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  let ok = false;
  let launched: Launched | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const prefix = (/\bepic=(\S+)/.exec(seeded)?.[1] ?? fail(`no epic in the seed output:\n${seeded}`)).split('-')[0]!;
    const tracker = path.join(s.ws, 'tracker');
    const bd = (...a: string[]) => run('bd', a, { ...s.env, BEADS_DIR: path.join(tracker, '.beads') }, tracker);
    const file = path.join(s.box, 'beads.jsonl');
    writeFileSync(file, beads(prefix).map((b) => JSON.stringify(b)).join('\n'));
    await bd('import', file);
    const id = (x: string) => `${prefix}-${x}`;

    launched = await launchApp(electron, s.env, [ROOT]);
    const { page } = launched;
    await page.setViewportSize(WIDE);
    const broke: string[] = [];
    const threw: string[] = [];
    page.on('pageerror', (e) => void (broke.push(e.message), threw.push(e.message)));
    page.on('console', (m) => void (m.type() === 'error' && broke.push(m.text())));
    const asked: string[] = [];
    page.on('request', (r) => void asked.push(r.url()));
    await page.getByRole('button', { name: 'Skip for now' }).click();
    await setTheme(page, 'light');

    const main = page.locator('main');
    const canvas = page.locator('.treecanvas');
    const drawer = page.locator('.pagecol > .detail:not(.empty)');
    const node = (x: string) => canvas.locator(`[data-bead-id="${id(x)}"]`);
    const shows = (name: string) => main.getByRole('group', { name: 'Show the beads as' }).or(main.getByRole('radiogroup', { name: 'Show the beads as' })).getByRole('radio', { name, exact: true });
    const go = (h: string) => page.evaluate((x) => void (location.hash = x), h);
    const openEpic = async (x: string, title: string) => {
      await go(`#/epics/${id(x)}`);
      await main.locator('section .epics').getByRole('heading', { name: title, exact: true }).waitFor();
    };
    const ids = () => canvas.locator('[data-bead-id]').evaluateAll((els) => els.map((e) => e.getAttribute('data-bead-id')!).sort());
    const drawnAll = (n: number) => until(`${n} beads in the tree`, 20_000, async () => ((await ids()).length === n ? true : undefined));
    const camera = () => canvas.locator('.react-flow__viewport').evaluate((el) => (el as HTMLElement).style.transform);
    const still = async () => {
      let was = '';
      await until('the picture to stand still', 10_000, async () => {
        const now = await camera();
        if (now === was) return true;
        was = now;
        return undefined;
      });
    };
    /** Whether the whole of it is in the tree, and in the page as it can be seen. */
    const inView = (l: Locator) =>
      l.evaluate((el) => {
        const [a, room, page] = [el, el.closest('.treecanvas')!, el.closest('main')!].map((e) => e.getBoundingClientRect()) as [DOMRect, DOMRect, DOMRect];
        return [room, page].every((r) => a.left >= r.left - 1 && a.right <= r.right + 1 && a.top >= r.top - 1 && a.bottom <= r.bottom + 1);
      });
    /** The last answer for each tree: what the names of its beads have to say. */
    type Answer = { id: string; nodes: { card: { id: string; title: string } }[]; links: { kind: string; from: string; to: string }[] };
    const answers = new Map<string, Answer>();
    page.on('response', (r) => {
      if (r.ok() && r.url().endsWith('/tree')) void r.json().then((t: Answer) => answers.set(t.id, t), () => undefined);
    });
    /** With nothing hidden: every bead has a name for a screen reader with every link of it in words, and nothing has no name. */
    const namesAll = async (what: string) => {
      const tree = answers.get(/epics\/([^?]+)/.exec(page.url())![1]!)!;
      const names = new Map(await canvas.locator('[data-bead-id]').evaluateAll((els) => els.map((e) => [e.getAttribute('data-bead-id')!, e.getAttribute('aria-label')!] as const)));
      const seen = await canvas.ariaSnapshot();
      for (const { card } of tree.nodes) {
        const name = names.get(card.id) ?? fail(`${what}: ${card.id} is not in the tree`);
        if (!name.startsWith(`${card.id} ${card.title}, `)) fail(`${what}: ${card.id} is called "${name}"`);
      }
      const says = (on: string, words: string, other: string) => {
        const list = names.get(on)!.split('. ').find((p) => p.startsWith(`${words} `))?.replace(/\.$/, '').slice(words.length + 1).split(', ') ?? [];
        if (!list.includes(other)) fail(`${what}: "${names.get(on)}" does not say "${words} ${other}"`);
      };
      for (const { kind, from, to } of tree.links) {
        if (kind === 'parent') says(to, 'Under', from);
        else {
          says(from, kind === 'blocks' ? 'Holds up' : 'Related to', to);
          says(to, kind === 'blocks' ? 'Waits for' : 'Related to', from);
        }
      }
      if (/^\s*- (?:img|graphics-)/m.test(seen)) fail(`${what}: a screen reader meets a picture with no name:\n${seen}`);
      const links = seen.split('\n').filter((l) => /^\s*- link /.test(l)).length;
      if (links !== tree.nodes.length) fail(`${what}: ${links} links for ${tree.nodes.length} beads`);
      return tree.links.length;
    };
    const focused = () => page.evaluate(() => document.activeElement?.getAttribute('data-bead-id'));
    const shot = async (name: string, inPage: Locator = canvas) => {
      const dir = process.env.STRAND_E2E_SHOTS;
      if (!dir) return;
      mkdirSync(dir, { recursive: true });
      for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
        await page.setViewportSize(viewport);
        for (const theme of Object.keys(THEMES) as Theme[]) {
          await setTheme(page, theme);
          await inPage.scrollIntoViewIfNeeded();
          await page.waitForTimeout(300);
          await page.screenshot({ path: path.join(dir, `${name}-${size}-${theme}.png`) });
        }
      }
      await setTheme(page, 'light');
      await page.setViewportSize(WIDE);
      await page.waitForTimeout(200);
    };

    // AT-1: the list first, then the tree, which stays after a reload.
    await openEpic('mix', 'Orders export');
    await main.getByRole('table').waitFor();
    same('the list is the default', [await shows('List').getAttribute('aria-checked'), await canvas.count()], ['true', 0]);
    same('the library is not loaded with the page', asked.filter((u) => u.includes('TreeCanvas')), []);
    await shows('Tree').click();
    await node('mix').waitFor();
    same('the list is gone', await main.getByRole('table').count(), 0);
    await page.reload();
    await node('mix').waitFor();
    same('the choice after a reload', await shows('Tree').getAttribute('aria-checked'), 'true');
    console.log('AT-1: an epic switches between its list and its tree, and the choice is kept after a reload');

    // AT-2 to AT-4: what is in it.
    await drawnAll(11);
    await main.getByLabel('Hide closed').click();
    await drawnAll(12);
    same('the beads', await ids(), ['button', 'docs', 'done', 'html', 'invoice', 'json', 'mix', 'rates', 'schema', 'sub', 'two', 'writer'].map(id).sort());
    for (const [x, words] of [['writer', [id('writer'), 'Write the file', 'feature', 'Specify']], ['html', [id('html'), HTML, 'bug', 'Backlog']], ['done', [id('done'), 'Pick a library', 'spike', 'Done']], ['sub', [id('sub'), 'Formats', 'epic', '1 more under it']], ['rates', [id('rates'), 'Outside']], ['two', ['Shared with billing', 'Outside']]] as const) {
      const text = (await node(x).textContent())!;
      for (const w of words) if (!text.includes(w)) fail(`the node of ${x} reads "${text}", with no "${w}"`);
    }
    same('a title is text', await canvas.locator('img').count(), 0);
    const left = async (x: string) => (await node(x).boundingBox())!.x;
    for (const [a, b] of [['mix', 'schema'], ['schema', 'writer'], ['writer', 'button'], ['writer', 'docs'], ['button', 'invoice'], ['rates', 'docs'], ['done', 'html']] as const) if ((await left(a)) >= (await left(b))) fail(`${a} is not left of ${b}`);
    if ((await node('json').textContent())!.includes('Outside')) fail('a bead under an epic of this one is marked as outside');
    // The lines, by their look and not their colour, in the picture and in the legend.
    const look = (l: Locator) => l.evaluate((el) => [el.getAttribute('stroke-dasharray') ?? 'solid', /(arrow|dot)\)$/.exec(el.getAttribute('marker-end') ?? '')?.[1] ?? 'none'].join(' '));
    const line = (kind: string, a: string, b: string) => canvas.locator(`[data-id="${kind} ${id(a)} ${id(b)}"] path`);
    const looks = { blocks: await look(line('blocks', 'schema', 'writer')), parent: await look(line('parent', 'mix', 'schema')), related: await look(line('related', 'button', 'html')) };
    same('three looks', new Set(Object.values(looks)).size, 3);
    for (const [kind, want] of Object.entries(looks)) {
      const entry = main.locator(`[data-line-kind="${kind}"]`);
      same(`the legend of ${kind}`, [await look(entry.locator('path')), (await entry.textContent())!.toLowerCase().startsWith(kind)], [want, true]);
    }
    await main.getByText('beads have no parent line').waitFor();
    // The boxes are plain cards. The edge has the colour of the epic, and so has the type of an epic.
    const inks = (x: string) =>
      node(x).evaluate(async (el) => {
        // A pill fades from one theme's colour to the next.
        await Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished.catch(() => undefined)));
        const ref = document.body.appendChild(document.createElement('i'));
        const of = (value: string) => ((ref.style.background = value), getComputedStyle(ref).backgroundColor);
        const names = ['card', 'background', ...Array.from({ length: 8 }, (_, i) => `epic-${i + 1}`)].map((n) => [of(`var(--${n})`), n] as const);
        // In the light theme a page and a card are the same white.
        const name = (e: Element | null) => (e ? (names.find(([c]) => c === getComputedStyle(e).backgroundColor)?.[1] ?? 'none') : 'none');
        const type = [...el.querySelectorAll('[data-variant]')].find((p) => /^(epic|task|feature|bug|spike)$/.test(p.textContent!))!;
        const out = [name(el.querySelector('[data-slot="card"]')), name(el.querySelector('[data-epic-edge]')), name(type)];
        ref.remove();
        return out;
      });
    await setTheme(page, 'dark');
    same('the boxes', [await inks('mix'), await inks('writer'), await inks('rates')], [['card', 'epic-5', 'epic-5'], ['card', 'epic-5', 'none'], ['card', 'epic-2', 'none']]);
    await setTheme(page, 'light');
    await namesAll('Orders export');
    await shot('mix');
    await page.emulateMedia({ forcedColors: 'active' });
    await shot('mix-forced');
    await page.emulateMedia({ forcedColors: null });
    console.log('AT-2, AT-3, AT-4: beads, their three kinds of line with a legend, and those outside the epic');

    // What is hidden or does not match says so, and no line is lost without a word.
    await main.getByLabel('Hide closed').click();
    await drawnAll(11);
    if (!(await node('html').textContent())!.includes('Hidden, closed: 1 before')) fail('a hidden blocker leaves no sign');
    await main.getByText('1 closed bead is hidden.').waitFor();
    const before = await camera();
    await main.locator('.vtools input').first().fill('write');
    await main.getByText('beads do not match the filters and are pale.').waitFor();
    same('a filter takes none out and does not move the picture', [(await ids()).length, await camera()], [11, before]);
    await setTheme(page, 'dark');
    same('a pale box has no colour of an epic, one that matches has', [await inks('schema'), await inks('sub'), await inks('writer')], [['background', 'none', 'none'], ['background', 'none', 'none'], ['card', 'epic-5', 'none']]);
    await setTheme(page, 'light');
    await shot('mix-filtered');
    await main.locator('.vtools').getByRole('button', { name: 'Clear' }).click();
    await main.getByText('are pale').waitFor({ state: 'detached' });

    // AT-2: a press opens the bead, with the tree still in view.
    await node('writer').click();
    await drawer.waitFor();
    same('the bead that is open', [await node('writer').getAttribute('aria-current'), new URL(page.url()).hash], ['true', `#/epics/${id('mix')}?bead=${id('writer')}`]);
    await still();
    if (!(await inView(node('writer')))) fail('the open bead is not in view beside the drawer');
    await expectWindowFit(page, 'the tree with the drawer open');
    await node('schema').click();
    await until('the other bead', 5_000, async () => ((await node('schema').getAttribute('aria-current')) === 'true' ? true : undefined));
    await shot('mix-drawer', node('schema'));
    await go(`#/epics/${id('mix')}`);
    await drawer.waitFor({ state: 'detached' });
    console.log('AT-2: a press opens the bead in the drawer, and the tree stays in view');

    // AT-7: the keyboard.
    await shows('Tree').focus();
    for (let i = 0; i < 5 && (await focused()) === null; i++) await page.keyboard.press('Tab');
    const stopped = await focused();
    if (!stopped) fail('Tab does not reach the tree');
    await page.keyboard.press('Home');
    same('Home goes to the epic', await focused(), id('mix'));
    await page.keyboard.press('ArrowRight');
    for (let i = 0; i < 10 && (await focused()) !== id('schema'); i++) await page.keyboard.press(i < 5 ? 'ArrowDown' : 'ArrowUp');
    same('down the column', await focused(), id('schema'));
    await page.keyboard.press('ArrowRight');
    same('along a line', await focused(), id('writer'));
    await still();
    same('the focus shows', await node('writer').evaluate((el) => [getComputedStyle(el).outlineStyle, getComputedStyle(el).outlineWidth, el.matches(':focus-visible')]), ['solid', '3px', true]);
    if (!(await inView(node('writer')))) fail('the focused bead is not in view');
    await shot('focus');
    same('one Tab stop', await canvas.locator('[data-bead-id][tabindex="0"]').count(), 1);
    await page.keyboard.press('Enter');
    await drawer.waitFor();
    same('Enter opens it and the focus stays', await focused(), id('writer'));
    await page.keyboard.press('F6');
    if (!(await drawer.evaluate((el) => el.contains(document.activeElement)))) fail('F6 does not go to the drawer');
    await drawer.getByRole('button', { name: /^Close/ }).focus();
    await page.keyboard.press('Enter');
    await drawer.waitFor({ state: 'detached' });
    await until('the focus back on the bead', 5_000, async () => ((await focused()) === id('writer') ? true : undefined));
    // What a screen reader gets: the name of a bead, and the way to the list.
    same('its name', await node('writer').getAttribute('aria-label'), `${id('writer')} Write the file, feature, Specify. Waits for ${id('schema')}. Holds up ${id('button')}, ${id('docs')}. Under ${id('mix')}.`);
    const help = await canvas.locator('.react-flow').evaluate((el) => document.getElementById(el.getAttribute('aria-describedby')!)!.textContent!);
    if (!/^Each bead here names its links, also those to beads outside the epic\. List, before this, is a table of the epic's own beads\./.test(help)) fail(`the tree is described as "${help}"`);
    await shows('List').click();
    const cells = await main.getByRole('table').locator('tbody tr').allTextContents();
    for (const x of ['schema', 'writer', 'button', 'docs', 'html']) if (!cells.some((t) => t.includes(id(x)))) fail(`${x} is not in the list`);
    if (!cells.some((t) => t.includes('Write the file') && t.includes(id('schema')))) fail('the list does not say what a bead waits for');
    await shows('Tree').click();
    console.log('AT-7: Tab, the arrow keys, Home and Enter work, the focus shows and comes back, and the list has the same beads');

    // bd refuses a cycle. One can still come from another tool or an old tracker, so the answer gets the link that closes it.
    await page.route(`**/api/epics/${id('ring')}/tree*`, async (route) => {
      const answer = await route.fetch();
      const tree = (await answer.json()) as { links: unknown[] };
      tree.links.push({ kind: 'blocks', from: id('r3'), to: id('r1') });
      await route.fulfill({ response: answer, json: tree });
    });
    // AT-5: the odd ones. bd gives the bead with two parents to Billing, whose tree shows the other parent.
    for (const [x, title, want] of [['ring', 'A knot', ['ring', 'r1', 'r2', 'r3']], ['far', 'Billing', ['far', 'rates', 'invoice', 'button', 'docs', 'mix', 'two']], ['empty', 'Nothing yet', ['empty']], ['flat', 'No order', ['flat', 'f0', 'f1', 'f2']]] as const) {
      await openEpic(x, title);
      await node(want.at(-1)!).waitFor();
      same(`the tree of ${title}`, await ids(), want.map(id).sort());
      await namesAll(title);
      await shot(x);
    }
    await openEpic('ring', 'A knot');
    await canvas.getByText('cycle', { exact: true }).waitFor();
    same('a cycle says so once', await canvas.getByText('cycle', { exact: true }).count(), 1);
    console.log('AT-5: a cycle, no links and an empty epic draw, each bead once');

    // AT-6: a hundred.
    await shows('List').click();
    await openEpic('big', 'The long plan');
    await main.getByRole('table').waitFor();
    same('no tree before the press', await canvas.count(), 0);
    const treeAsked = asked.filter((u) => u.endsWith('/tree')).length;
    const drawn = await page.evaluate(async (n) => {
      const from = performance.now();
      [...document.querySelectorAll<HTMLElement>('main [role="radio"]')].find((b) => b.textContent === 'Tree')!.click();
      while (document.querySelectorAll('.treecanvas [data-bead-id]').length < n || !document.querySelector('.treecanvas .react-flow__edge path')) await new Promise((r) => requestAnimationFrame(r));
      return Math.round(performance.now() - from);
    }, BIG + 1);
    same('the press asks for the tree', asked.filter((u) => u.endsWith('/tree')).length, treeAsked + 1);
    same('all of them', (await ids()).length, BIG + 1);
    if (drawn > DRAWN_MS) fail(`${BIG} beads took ${drawn} ms to draw`);
    const zoom = async () => Number(/scale\(([\d.]+)\)/.exec(await camera())![1]);
    const named = await namesAll('The long plan');
    console.log(`AT-7: the names of ${BIG + 1} beads say all ${named} links, and no line is a picture with no name`);
    same('the first view can be read', await zoom(), 0.75);
    if (!(await inView(node('big')))) fail('the epic is not in the first view');
    await shot('big');
    const room = (await canvas.boundingBox())!;
    const middle = { x: room.x + room.width / 2, y: Math.min(room.y + room.height / 2, 780) };
    await page.evaluate(() => {
      const w = window as unknown as { frames: number[] };
      w.frames = [];
      let last = performance.now();
      const tick = (t: number) => (w.frames.push(t - last), (last = t), requestAnimationFrame(tick));
      requestAnimationFrame(tick);
    });
    const at = await camera();
    const hash = new URL(page.url()).hash;
    await page.mouse.move(middle.x, middle.y);
    await page.mouse.down();
    for (let i = 1; i <= 60; i++) await page.mouse.move(middle.x - i * 5, middle.y - Math.round(40 * Math.sin(i / 10)));
    await page.mouse.up();
    if ((await camera()) === at) fail('a drag does not move the picture');
    same('a drag that starts on a bead opens none', new URL(page.url()).hash, hash);
    // The wheel scrolls the page; with Ctrl it zooms.
    const [z, top] = [await zoom(), await main.evaluate((el) => el.scrollTop)];
    await page.mouse.wheel(0, top > 60 ? -60 : 60);
    await until('the page to scroll', 5_000, async () => ((await main.evaluate((el) => el.scrollTop)) !== top ? true : undefined));
    same('the wheel does not zoom', await zoom(), z);
    await page.keyboard.down('Control');
    for (let i = 0; i < 20; i++) await page.mouse.wheel(0, 40);
    await page.keyboard.up('Control');
    await until('Ctrl and the wheel to zoom', 5_000, async () => ((await zoom()) < z ? true : undefined));
    const frames = (await page.evaluate(() => (window as unknown as { frames: number[] }).frames)).sort((a, b) => a - b);
    const [half, most] = [frames[Math.floor(frames.length / 2)]!, frames[Math.floor(frames.length * 0.95)]!];
    if (most > FRAME_MS) fail(`a drag and a zoom of ${BIG} beads: one frame in twenty takes over ${Math.round(most)} ms`);
    console.log(`AT-6: ${BIG} beads drawn in ${drawn} ms; a drag and a zoom over ${frames.length} frames, ${Math.round(half)} ms in the middle and ${Math.round(most)} ms at the 95th percentile`);

    await main.getByRole('button', { name: 'Show all', exact: true }).click();
    await still();
    const outside = await canvas.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return [...el.querySelectorAll('[data-bead-id]')].filter((n) => {
        const b = n.getBoundingClientRect();
        return b.left < r.left || b.right > r.right || b.top < r.top || b.bottom > r.bottom;
      }).length;
    });
    same('Show all shows all', outside, 0);
    await shot('big-all');
    const all = await zoom();
    await main.getByRole('button', { name: 'Zoom in', exact: true }).click();
    await still();
    if ((await zoom()) <= all) fail('Zoom in does not zoom in');
    await main.getByRole('button', { name: 'Zoom out', exact: true }).click();
    await still();

    // A poll that finds nothing new draws nothing, and one that does keeps the view and the focus.
    await node('big0').focus();
    await still();
    const kept = [await camera(), await focused()];
    const poll = async () => {
      const answer = page.waitForResponse((r) => r.url().endsWith('/tree'));
      await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
      await answer;
      await page.waitForTimeout(500);
    };
    await page.evaluate(() => {
      const w = window as unknown as { drawn: number };
      w.drawn = 0;
      new MutationObserver((l) => void (w.drawn += l.length)).observe(document.querySelector('.treecanvas')!, { subtree: true, childList: true, attributes: true, characterData: true });
    });
    await poll();
    same('a poll with nothing new', [await page.evaluate(() => (window as unknown as { drawn: number }).drawn), await camera(), await focused()], [0, ...kept]);
    await bd('update', id('big1'), '--title=Renamed meanwhile');
    await until('the new title', 40_000, async () => {
      await poll();
      return (await node('big1').textContent())!.includes('Renamed meanwhile') ? true : undefined;
    });
    if (!(await page.evaluate(() => (window as unknown as { drawn: number }).drawn))) fail('the check for drawing sees no drawing');
    same('a poll with a new title', [await camera(), await focused()], kept);
    console.log('AT-6: zoom, drag and Show all work, and a poll keeps the view and the focus');

    for (const viewport of [WIDE, NARROW]) {
      await page.setViewportSize(viewport);
      await expectWindowFit(page, `the tree at ${viewport.width}`);
      await node('big3').evaluate((el) => (el as HTMLElement).click());
      await drawer.waitFor();
      await still();
      if (!(await inView(node('big3')))) fail(`at ${viewport.width} the open bead is not in view`);
      await expectWindowFit(page, `the tree and the drawer at ${viewport.width}`);
      await go(`#/epics/${id('big')}`);
      await drawer.waitFor({ state: 'detached' });
    }

    // Its room: with the page scrolled to it, the picture with its bar and notes is what the page shows.
    for (const viewport of [{ width: 1920, height: 1080 }, { width: 1440, height: 900 }, WIDE, NARROW]) {
      await page.setViewportSize(viewport);
      await page.waitForTimeout(200);
      const r = await main.evaluate((el) => {
        const c = el.querySelector('.treecanvas')!;
        const [bar, notes] = [c.parentElement!.querySelector('.treelines')!, c.parentElement!.lastElementChild!];
        bar.scrollIntoView();
        const box = (e: Element) => e.getBoundingClientRect();
        return { page: el.clientHeight, canvas: box(c).height, all: box(notes).bottom - box(bar).top, under: box(c.closest('[data-slot="card"]')!).bottom - box(notes).bottom };
      });
      console.log(`AT-6: at ${viewport.width}x${viewport.height} the picture is ${Math.round(r.canvas)} of the ${r.page} px of the page, ${Math.round(r.all)} with its bar and notes, and ${Math.round(r.under)} px are empty under them`);
      if (r.canvas < r.page * 0.75 || r.all > r.page) fail(`at ${viewport.width}x${viewport.height} the picture does not use the page: ${JSON.stringify(r)}`);
    }
    await page.setViewportSize(WIDE);

    // The credit of React Flow: seen, a link, and not over a bead.
    const credit = main.getByRole('link', { name: 'React Flow', exact: true });
    same('the credit', [await credit.isVisible(), await credit.getAttribute('href'), await canvas.getByText('React Flow').count()], [true, 'https://reactflow.dev', 0]);

    // The focused bead goes away at a poll: the focus is on the epic, not on nothing.
    await node('big4').focus();
    await bd('close', id('big4'), '--force');
    await until('the closed bead to go', 40_000, async () => {
      await poll();
      return (await node('big4').count()) === 0 ? true : undefined;
    });
    same('the focus after its bead went', await focused(), id('big'));

    if (broke.length) fail(`the page threw or logged: ${broke.join('; ')}`);
    // From here on answers fail on purpose, which the browser logs.
    const words = main.getByText('The tree could not be shown.');
    const answer = (x: string, change: (t: { nodes: unknown[]; links: unknown[] }) => void) =>
      page.route(`**/api/epics/${id(x)}/tree`, async (route) => {
        const real = await route.fetch();
        const tree = (await real.json()) as { nodes: { card: { id: string } }[]; links: unknown[] };
        change(tree);
        await route.fulfill({ response: real, json: tree });
      });
    // A layout that throws leaves the page, and List.
    await answer('flat', (t) => void t.nodes.push({ card: null }));
    await openEpic('flat', 'No order');
    await words.waitFor();
    await shows('List').click();
    await main.getByRole('table').waitFor();
    await shows('Tree').click();
    await words.waitFor();
    // The next epic does not start with the failure of this one.
    let send = () => {};
    const held = new Promise<void>((r) => (send = r));
    await page.route(`**/api/epics/${id('empty')}/tree`, async (route) => (await held, await route.continue()));
    await openEpic('empty', 'Nothing yet');
    await main.getByText('Reading the tree').waitFor();
    same('no failure of another epic', await words.count(), 0);
    send();
    await node('empty').waitFor();
    await page.route(`**/api/epics/${id('far')}/tree`, (route) => route.fulfill({ status: 500, json: { error: 'on purpose' } }));
    await openEpic('far', 'Billing');
    await words.waitFor();
    await page.unroute(`**/api/epics/${id('empty')}/tree`);
    await page.route(`**/api/epics/${id('empty')}/tree`, async (route) => (await new Promise((r) => setTimeout(r, 1500)), await route.continue()));
    await openEpic('empty', 'Nothing yet');
    await main.getByText('Reading the tree').waitFor();
    same('no failed answer of another epic', await words.count(), 0);
    await node('empty').waitFor();
    // Five hundred in a chain, where the first three hold up all later ones: it once took the page down.
    await answer('flat', (t) => {
      const [epic, first] = t.nodes as { card: { id: string } }[];
      const ids = Array.from({ length: 500 }, (_, i) => `${id('long')}${i}`);
      t.nodes = [epic, ...ids.map((x) => ({ card: { ...first!.card, id: x } }))];
      t.links = ids.flatMap((x, i) => [{ kind: 'parent', from: epic!.card.id, to: x }, ...[...new Set([i - 1, 0, 1, 2])].filter((b) => b >= 0 && b < i).map((b) => ({ kind: 'blocks', from: ids[b], to: x }))]);
    });
    const began = Date.now();
    await openEpic('flat', 'No order');
    await drawnAll(501);
    console.log(`AT-6: 500 beads with 2000 links drawn in ${Date.now() - began} ms`);
    // Deleted somewhere else: the page goes on, with no error over the next epic.
    await openEpic('ring', 'A knot');
    await node('ring').waitFor();
    await page.unroute(`**/api/epics/${id('ring')}/tree*`);
    const missing = page.waitForResponse((x) => x.url().endsWith(`${id('ring')}/tree`) && x.status() === 404, { timeout: 60_000 });
    await bd('delete', id('r1'), id('r2'), id('r3'), id('ring'), '--force');
    await until('the deleted epic to go', 60_000, async () => {
      await page.evaluate(() => void document.dispatchEvent(new Event('visibilitychange')));
      await page.waitForTimeout(500);
      return (await main.getByText('A knot').count()) === 0 ? true : undefined;
    });
    await missing;
    await canvas.waitFor();
    same('no word of the deleted epic', await page.getByText('not found').count(), 0);
    console.log('A layout that throws, a failed answer, a deleted epic: each says so in its place, and the page goes on');
    same('nothing uncaught', threw, []);

    // Everything it needs comes from the app itself.
    const origin = new URL(page.url()).origin;
    same('nothing from elsewhere', asked.filter((u) => /^(?:https?|wss?):/.test(u) && !u.startsWith(origin)), []);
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
  console.log('PASS: the tree of an epic');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
