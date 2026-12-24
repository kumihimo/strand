/**
 * End-to-end check (Linux): the changes of a bead in the desktop app. The Files tab (a tree of the changed files) among
 * the details, and the Diff tab beside the session, over a live terminal.
 *
 *   npm run test:files          (builds the UI first)
 *   node scripts/e2e/files.ts   (with dist/ui already built)
 *
 * Runs in a sandbox with the demo workspace, a repo with every kind of change and one as large as the Diff tab shows.
 * The stand-in for claude prints its size at each change. Set STRAND_E2E_SHOTS to a folder to keep screenshots. Needs a
 * display, bd on PATH and git. The sandbox is removed on a pass and kept on a failure.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostDir, hostFile } from '../../src/host/paths.ts';
import { ROOT, api, expectWindowFit, fail, launchApp, quitApp, run, sandbox, standIn, stopHost, until, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };
/** Within the limits of src/core/diff.ts (300 files, 20,000 lines), and one file over them. */
const MANY = 300;
const LINES_EACH = 65;
/** The page may not stand still longer than this while every file is opened, and when the diff shows again. */
const STILL_MS = 1000;
const BACK_MS = 500;
/** A step of the scroll through all of them, on average over some, however many are drawn by then. */
const STEP_MS = 100;

const tab = (page: Page, name: 'Session' | 'Diff' | 'Files' | 'Story') => page.getByRole('tab', { name: new RegExp(`^${name}`) });
const tree = (page: Page) => page.getByRole('tree', { name: 'Changed files' });
const item = (page: Page, name: string) => tree(page).getByRole('treeitem', { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(,|$)`) });
const button = (page: Page, name: string) => page.locator('.detail').getByRole('button', { name, exact: true });
const screen = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.detail .xterm-rows > div')].map((d) => d.textContent).join('\n'));
const shows = (page: Page, text: string) => until(`${text} on the terminal`, 15_000, async () => ((await screen(page)).includes(text) ? true : undefined));

/**
 * A claude that fills the screen by position and draws again only at a new size, as a program on the alternate screen
 * does: replayed into a terminal of another size it is garbled until it hears of a new one.
 */
const FULL_SCREEN = (marker: string) => `import { writeFileSync } from 'node:fs';
if (process.argv.includes('--version')) { console.log('2.0.0 (Claude Code)'); process.exit(0); }
writeFileSync(${JSON.stringify(marker)}, String(process.pid));
const o = process.stdout;
const draw = () => {
  o.write('\\x1b[?1049h\\x1b[2J');
  for (let r = 1; r <= o.rows; r++) o.write('\\x1b[' + r + ';1H' + ('R' + r + ' ').padEnd(o.columns - 4, '.') + 'END');
};
draw();
o.on('resize', draw);
process.stdin.setRawMode(true);
process.stdin.resume();
`;

/** Every row of the terminal in `pane` is the row that program drew there, across its whole width. */
async function expectDrawn(page: Page, what: string, pane = '.detail'): Promise<string> {
  const read = () => page.locator(`${pane} .termhost`).evaluate((h) => {
    const rows = [...h.querySelectorAll('.xterm-rows > div')].map((d) => d.textContent!.trimEnd());
    return { rows, wrong: rows.filter((t, i) => !new RegExp(`^R${i + 1} \\.+END$`).test(t)).length };
  });
  const o = await until(`the full screen (${what})`, 5_000, async () => { const now = await read(); return now.rows.length > 5 && !now.wrong ? now : undefined; }).catch(read);
  if (o.wrong || o.rows.length <= 5) fail(`${what}: ${o.wrong} of ${o.rows.length} rows are garbled: ${JSON.stringify(o.rows.slice(0, 3))}`);
  return `${o.rows[0]!.length + 1}x${o.rows.length}`;
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.mouse.move(700, 20);
  await page.waitForTimeout(250);
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
}

async function openBead(page: Page, id: string): Promise<void> {
  await page.evaluate((h) => void (location.hash = h), `#/board?bead=${id}`);
  await page.locator(`section[aria-label^="Bead ${id}:"] .tabbar`).waitFor({ timeout: 20_000 });
  await page.waitForTimeout(300);
}

/** The rows of the tree: level, what a screen reader says, and whether it is open. */
const rows = (page: Page) =>
  tree(page).evaluate((t) => [...t.querySelectorAll('[role="treeitem"]')].map((r) => `${r.getAttribute('aria-level')} ${r.getAttribute('aria-label')}${r.hasAttribute('aria-expanded') ? ` [${r.getAttribute('aria-expanded') === 'true' ? 'open' : 'folded'}]` : ''}`));
/** Every file of the Diff tab: its path, and whether it is open. */
const files = (page: Page) => page.locator('[data-diff-file]').evaluateAll((all) => all.map((el) => ({ path: el.getAttribute('data-diff-file')!, open: el.querySelector('[data-diff-name]')!.getAttribute('aria-expanded') === 'true' })));
const openFiles = async (page: Page) => (await files(page)).filter((f) => f.open).map((f) => f.path);
const codes = (page: Page) => page.locator('diffs-container').count();
const drawn = (page: Page, file: string) =>
  page.waitForFunction((f) => [...document.querySelectorAll('[data-diff-file]')].some((e) => e.getAttribute('data-diff-file') === f && !!e.querySelector('diffs-container')?.shadowRoot?.querySelector('[data-line]')), file, { timeout: 20_000 });

/** The file is on screen under its bar, with the focus on its name. */
async function expectAt(page: Page, file: string, what: string): Promise<void> {
  await page.waitForTimeout(400);
  const o = await page.evaluate((f) => {
    const el = [...document.querySelectorAll('[data-diff-file]')].find((e) => e.getAttribute('data-diff-file') === f)!;
    const head = el.querySelector('[data-diff-name]')!;
    const b = head.getBoundingClientRect();
    const on = document.elementFromPoint(b.left + 5, b.top + b.height / 2);
    return { seen: !!on && head.contains(on), focus: document.activeElement === head, top: Math.round(b.top), at: document.activeElement?.outerHTML.slice(0, 100) };
  }, file);
  if (!o.seen || !o.focus) fail(`${what}: ${file} is not in view with the focus: ${JSON.stringify(o)}`);
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:files does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  standIn(s);
  let ok = false;
  let launched: Launched | undefined;
  let hostPid: number | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const [build, verify, specify] = [id('build'), id('verify'), id('specify')];
    const bd = (...args: string[]) => run('bd', args, s.env, path.join(s.ws, 'tracker'));

    // A repo with every kind of change on one branch, and as many files as are shown on another.
    const repo = path.join(s.ws, 'every-kind');
    const git = (...args: string[]) => run('git', args, s.env, repo);
    const write = (file: string, text: string | Buffer) => {
      mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
      writeFileSync(path.join(repo, file), text);
    };
    const commit = async (msg: string) => (await git('add', '-A'), await git('-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg));
    mkdirSync(repo);
    await git('init', '-q', '-b', 'main');
    const plain = (n: number, tag = '') => Array.from({ length: n }, (_, i) => `export const value${i} = ${i};${tag}`).join('\n') + '\n';
    write('src/core/old-name.ts', plain(30));
    write('src/core/gone.ts', plain(12));
    write('lib', 'a file that becomes a folder\n');
    write('src/ui/item10.ts', plain(40));
    await commit('first');
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
    await git('checkout', '-q', '-b', 'demo/kinds');
    await git('mv', 'src/core/old-name.ts', 'src/core/new-name.ts');
    await git('rm', '-q', 'src/core/gone.ts', 'lib');
    write('lib/inner.ts', plain(5));
    write('src/ui/item10.ts', plain(40, ' // changed'));
    write('src/ui/item2.ts', plain(80));
    write('src/ui/logo.png', Buffer.from([0x89, 0x50, 0, 1, 2, 3, 0]));
    write('data/huge.ts', plain(4000));
    write('__proto__/constructor.ts', plain(3));
    write('docs/with space/"quoted" שלום.md', 'text\n');
    write(`docs/${'a-long-name-'.repeat(12)}.md`, 'text\n');
    await commit('every kind');
    await git('checkout', '-q', '-b', 'demo/many', 'main');
    for (let i = 0; i < MANY; i++) write(`pkg/part-${i % 20}/file-${i}.ts`, plain(LINES_EACH, ` // ${i}`));
    await commit('many');
    await git('checkout', '-q', '-b', 'demo/over', 'main');
    for (let i = 0; i <= MANY; i++) write(`pkg/part-${i % 20}/file-${i}.ts`, 'one\n');
    await commit('over');
    await git('checkout', '-q', 'main');
    write('todo.txt', 'one\n');
    const made = async (title: string, branch: string) => (JSON.parse(await bd('create', `--title=${title}`, '-t', 'task', '-l', `repo:every-kind,branch:${branch}`, '--json')) as { id: string }).id;
    const [kinds, many, over] = [await made('Every kind of change', 'demo/kinds'), await made('Many files', 'demo/many'), await made('More than is shown', 'demo/over')];

    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await page.setViewportSize(WIDE);
    await button(page, 'Skip for now').or(page.getByRole('button', { name: 'Skip for now' })).click({ timeout: 5_000 }).catch(() => undefined);
    const reads: string[] = [];
    const scripts: string[] = [];
    page.on('request', (r) => {
      if (/\/diff\/(branch|uncommitted)$/.test(r.url())) reads.push(r.url().split('/').at(-1)!);
      if (/DiffCode/.test(r.url())) scripts.push(r.url());
    });
    page.on('pageerror', (e) => console.log(`page error: ${e.message}`));

    // AT-1, AT-3, AT-4: nothing is read until a tab shows it; the tree has every folder open and no code.
    await openBead(page, kinds);
    const names = await page.getByRole('tablist', { name: 'Session and diff' }).getByRole('tab').allInnerTexts();
    if (names.join('|') !== 'Session|Diff') fail(`the session's tabs read ${names.join('|')}`);
    if (reads.length) fail('the changes were read before a tab showed them');
    await tab(page, 'Files').click();
    await item(page, 'item2.ts').waitFor({ timeout: 20_000 });
    const long = `${'a-long-name-'.repeat(12)}.md`;
    const want = [
      '1 __proto__ [open]', '2 constructor.ts, Added, 3 added, 0 removed',
      '1 data [open]', '2 huge.ts, Added, Too large, 4000 added, 0 removed',
      '1 docs [open]', '2 with space [open]', '3 "quoted" שלום.md, Added, 1 added, 0 removed', `2 ${long}, Added, 1 added, 0 removed`,
      '1 lib [open]', '2 inner.ts, Added, 5 added, 0 removed',
      '1 src [open]', '2 core [open]', '3 gone.ts, Deleted, 0 added, 12 removed', '3 new-name.ts, Renamed from src/core/old-name.ts, 0 added, 0 removed',
      '2 ui [open]', '3 item2.ts, Added, 80 added, 0 removed', '3 item10.ts, Modified, 40 added, 40 removed', '3 logo.png, Added, Binary',
      '1 lib, Deleted, 0 added, 1 removed',
    ];
    const got = await rows(page);
    if (got.join('\n') !== want.join('\n')) fail(`the tree reads\n${got.join('\n')}`);
    if (await codes(page)) fail('there is code in the details');
    if (await page.locator('[data-diff-file]').count()) fail('the Diff tab was drawn before it was asked for');
    await shot(page, 'tree');
    await item(page, 'src').click();
    if ((await rows(page)).slice(-2).join('|') !== '1 src [folded]|1 lib, Deleted, 0 added, 1 removed') fail(`folding src gives ${(await rows(page)).slice(-2).join('|')}`);
    await item(page, 'src').click();
    if ((await rows(page)).join() !== want.join()) fail('unfolding src does not bring its rows back');
    console.log(`AT-3, AT-4, AT-8: ${want.length} rows with status and counts, folders open, one folds and unfolds, no code; read once: ${reads.length === 1}`);

    // AT-9: the tree from the keyboard. One tab stop.
    const focus = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent);
    if ((await tree(page).locator('[tabindex="0"]').count()) !== 1) fail('the tree has more than one tab stop');
    await item(page, 'src').focus();
    const walk: [string, string][] = [['ArrowRight', 'core'], ['ArrowDown', 'gone.ts'], ['ArrowLeft', 'core'], ['End', 'lib, Deleted'], ['Home', '__proto__'], ['s', 'src'], ['ArrowUp', 'inner.ts']];
    for (const [key, to] of walk) {
      await page.keyboard.press(key);
      if (!(await focus())?.startsWith(to)) fail(`${key} goes to ${await focus()}, not ${to}`);
    }
    await item(page, 'core').focus();
    await page.keyboard.press('ArrowLeft');
    if (!(await rows(page)).includes('2 core [folded]')) fail('Left does not fold a folder');
    await page.keyboard.press('Space');
    if (!(await rows(page)).includes('2 core [open]')) fail('Space does not unfold a folder');
    await page.keyboard.press('Tab');
    if (await page.evaluate(() => !!document.activeElement?.closest('[role="tree"]'))) fail('Tab stays in the tree');
    await page.keyboard.press('Shift+Tab');
    if ((await focus()) !== 'core') fail(`Shift+Tab goes back to ${await focus()}, not to core`);
    console.log('AT-9: one tab stop; the arrows, Home, End, a letter, Space');

    // AT-5: Enter on a file opens the Diff tab at that file. Only that one is open, and the renderer loads now.
    if (scripts.length) fail('the renderer loaded before a file was opened');
    await item(page, 'item10.ts').focus();
    await page.keyboard.press('Enter');
    await drawn(page, 'src/ui/item10.ts');
    await expectAt(page, 'src/ui/item10.ts', 'Enter in the tree');
    if ((await openFiles(page)).join() !== 'src/ui/item10.ts') fail(`open are ${(await openFiles(page)).join()}`);
    if (reads.length !== 1) fail(`a press in the tree read the changes again: ${reads.join()}`);
    await shot(page, 'tree-and-diff');
    for (const [name, file, why] of [['huge.ts', 'data/huge.ts', 'This file is too large to show here.'], ['logo.png', 'src/ui/logo.png', 'Binary file, not shown.'], ['new-name.ts', 'src/core/new-name.ts', 'Renamed with no other change.'], ['gone.ts', 'src/core/gone.ts', ''], ['item10.ts', 'src/ui/item10.ts', '']] as const) {
      await item(page, name).click();
      await expectAt(page, file, `a press on ${name}`);
      if (why && !(await page.locator(`[data-diff-file="${file}"]`).getByText(why).isVisible())) fail(`${name} does not say "${why}"`);
      if ((await tree(page).locator('[aria-current]').evaluateAll((all) => all.map((e) => e.getAttribute('data-tree-file')))).join() !== file) fail(`${name} is not the current file of the tree`);
    }
    // The odd names, both of the same name included.
    for (const file of ['docs/with space/"quoted" שלום.md', '__proto__/constructor.ts', 'lib', 'lib/inner.ts']) {
      await tree(page).locator('[data-tree-file]').evaluateAll((all, f) => (all.find((e) => e.getAttribute('data-tree-file') === f) as HTMLElement).click(), file);
      await expectAt(page, file, 'an odd name');
    }
    console.log('AT-5, AT-8: a press opens the file, brings it into view and gives it the focus: code, renamed, deleted, binary, too large, odd names');

    // AT-6: one choice and one answer for both.
    const chosen = () => page.locator('.detail').getByRole('radio', { name: 'Uncommitted' }).evaluateAll((all) => all.map((e) => e.getAttribute('aria-checked')).join());
    await page.locator('.left').getByRole('radio', { name: 'Uncommitted' }).click();
    await item(page, 'todo.txt').waitFor({ timeout: 20_000 });
    if ((await chosen()) !== 'true,true' || (await files(page)).map((f) => f.path).join() !== 'todo.txt') fail(`Uncommitted in the tree leaves the diff on ${await chosen()}: ${(await files(page)).map((f) => f.path).join()}`);
    if ((await openFiles(page)).length) fail('a file of the other choice starts open');
    writeFileSync(path.join(repo, 'todo2.txt'), 'two\n');
    await page.locator('.difftab').getByRole('button', { name: 'Refresh' }).click();
    await item(page, 'todo2.txt').waitFor({ timeout: 20_000 });
    if ((await files(page)).length !== 2) fail('Refresh in the Diff tab gives the two different files');
    await page.locator('.difftab').getByRole('radio', { name: 'Branch' }).click();
    await item(page, 'huge.ts').waitFor({ timeout: 20_000 });
    if ((await chosen()) !== 'false,false') fail('Branch in the diff is not Branch in the tree');
    if (!(await openFiles(page)).includes('src/ui/item10.ts')) fail('the files open under Branch are closed after a look at Uncommitted');
    // Refresh keeps what is open, folded and where.
    await item(page, 'docs').click();
    const before = [await openFiles(page), await rows(page), await page.locator('.difftab .dbody').evaluate((e) => ((e.scrollTop = 200), e.scrollTop))].map(String).join();
    await page.locator('.left').getByRole('button', { name: 'Refresh' }).focus();
    const n = reads.length;
    await page.keyboard.press('Enter');
    // The button is off for the read, and has the focus again after it.
    await until('the changes to be read again', 10_000, () => (reads.length > n ? true : undefined));
    await until('the focus back on Refresh', 10_000, async () => ((await focus()) === 'Refresh' ? true : undefined)).catch(async () => fail(`after Refresh the focus is on ${(await focus())?.slice(0, 40)}`));
    await page.waitForTimeout(200);
    const after = [await openFiles(page), await rows(page), await page.locator('.difftab .dbody').evaluate((e) => e.scrollTop)].map(String).join();
    if (after !== before || reads.length !== n + 1) fail(`Refresh read ${reads.length - n} times and changed\n${before}\nto\n${after}`);
    console.log('AT-6: Branch or Uncommitted is one choice, from either side; one Refresh for both keeps open files, folded folders and the place');

    // AT-2: another bead: every file closed, none read twice, and one button for all.
    await openBead(page, verify);
    if ((await tab(page, 'Diff').getAttribute('aria-selected')) !== 'false') fail('another bead does not open on its session');
    await tab(page, 'Diff').click();
    await page.locator('[data-diff-file="src/orders.ts"]').waitFor({ timeout: 20_000 });
    if ((await files(page)).length !== 4 || (await openFiles(page)).length || (await codes(page))) fail(`the diff starts with ${(await openFiles(page)).join() || 'code'} open`);
    const heads = (await page.locator('[data-diff-file] h4').evaluateAll((all) => all.map((h) => h.parentElement!.innerText.replace(/\s+/g, ' ').trim()))).join('|');
    if (!heads.includes('src/orders.ts Modified +7 7 added −3 3 removed') || !heads.includes('docs/pages.png Added Binary')) fail(`the closed files read ${heads}`);
    await button(page, 'Expand all').click();
    await drawn(page, 'src/orders.ts');
    if ((await openFiles(page)).length !== 2) fail(`Expand all opens ${(await openFiles(page)).join()}`);
    await button(page, 'Collapse all').click();
    if ((await openFiles(page)).length || (await codes(page))) fail('Collapse all leaves code');
    console.log('AT-1, AT-2: the Diff tab lists four files, all closed with status and counts; Expand all and Collapse all');

    // As many files as are shown, all opened at once.
    await openBead(page, many);
    await tab(page, 'Diff').click();
    await page.locator('[data-diff-file]').nth(MANY - 1).waitFor({ state: 'attached', timeout: 30_000 });
    await page.evaluate(() => {
      const w = window as unknown as { still: number; last: number; stop: boolean };
      [w.still, w.last, w.stop] = [0, performance.now(), false];
      const tick = () => {
        const now = performance.now();
        w.still = Math.max(w.still, now - w.last);
        w.last = now;
        if (!w.stop) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const t0 = Date.now();
    await button(page, 'Expand all').click();
    await drawn(page, (await files(page))[0]!.path);
    const first = Date.now() - t0;
    await page.waitForTimeout(1500);
    const o = await page.evaluate(() => (window as unknown as { still: number }).still);
    if ((await openFiles(page)).length !== MANY) fail(`Expand all opened ${(await openFiles(page)).length} of ${MANY} files`);
    const atOnce = await codes(page);
    if (o > STILL_MS) fail(`Expand all held the page for ${Math.round(o)} ms`);
    // To the end, and then to one in the middle from the tree.
    await page.locator('.difftab .dbody').evaluate((e) => (e.scrollTop = e.scrollHeight));
    await drawn(page, (await files(page)).at(-1)!.path);
    const room = await page.locator('[data-diff-file]').evaluateAll((all) => {
      const heights = (drawn: boolean) => all.filter((e) => !!e.querySelector('diffs-container') === drawn).map((e) => Math.round(e.getBoundingClientRect().height));
      return { drawn: Math.max(...heights(true)), waiting: Math.max(...heights(false)) };
    });
    if (Math.abs(room.drawn - room.waiting) > 60) fail(`a file is ${room.waiting} px high before it is drawn and ${room.drawn} px after`);
    await tab(page, 'Files').click();
    await item(page, 'file-150.ts').click();
    await drawn(page, 'pkg/part-10/file-150.ts');
    await page.waitForTimeout(800);
    await expectAt(page, 'pkg/part-10/file-150.ts', 'a file in the middle of many');
    await item(page, 'part-0').focus();
    const keys = Date.now();
    for (let i = 0; i < 20; i++) await page.keyboard.press('ArrowDown');
    const perKey = (Date.now() - keys) / 20;
    if (perKey > 100) fail(`a key in a tree of ${MANY} files takes ${perKey} ms`);
    const total = await page.evaluate(() => (window as unknown as { still: number; stop: boolean }).still);
    console.log(`AT-2: Expand all with ${MANY} files and ${MANY * LINES_EACH} lines: the first code after ${first} ms, the page still for at most ${Math.round(o)} ms (${Math.round(total)} ms with the jumps), ${atOnce} of them drawn; a key in the tree takes ${Math.round(perKey)} ms`);
    await shot(page, 'many');
    // Through all of it, so that every file is drawn: no step gets slow, nothing jumps, and the diff comes back at once.
    const list = page.locator('.difftab .dbody');
    const through = await list.evaluate(async (e) => {
      const [steps, jumps]: [number[], number[]] = [[], []];
      e.scrollTop = 0;
      await new Promise((r) => setTimeout(r, 300));
      let [from, n] = [performance.now(), 0];
      while (e.scrollTop + e.clientHeight < e.scrollHeight - 1) {
        const top = e.getBoundingClientRect().top;
        const first = [...e.querySelectorAll('[data-diff-file]')].find((x) => x.getBoundingClientRect().bottom > top + 5)!;
        const [was, at] = [first.getBoundingClientRect().bottom, e.scrollTop];
        e.scrollTop += 1500;
        const moved = e.scrollTop - at;
        await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
        jumps.push(Math.abs(first.getBoundingClientRect().bottom - was + moved));
        if (++n % 30 === 0) {
          steps.push(Math.round((performance.now() - from) / 30));
          from = performance.now();
        }
      }
      return { steps, jump: Math.round(Math.max(...jumps)) };
    });
    console.log(`scrolling through: ${through.steps.join(', ')} ms a step, the largest jump ${through.jump} px, ${await codes(page)} files drawn`);
    if (Math.max(...through.steps) > STEP_MS) fail(`a step of the scroll takes up to ${Math.max(...through.steps)} ms`);
    if (through.jump > 40) fail(`the list jumps by ${through.jump} px while it scrolls`);
    /** The longest the page stands still from `act` on. */
    const still = async (act: () => Promise<unknown>) => {
      await page.evaluate(() => void ((window as unknown as { still: number }).still = 0));
      await act();
      await page.waitForTimeout(1200);
      return Math.round(await page.evaluate(() => (window as unknown as { still: number }).still));
    };
    await item(page, 'file-150.ts').click();
    await page.waitForTimeout(600);
    await expectAt(page, 'pkg/part-10/file-150.ts', 'a file in the middle with all of them drawn');
    await tab(page, 'Session').click();
    const back = await still(() => tab(page, 'Diff').click());
    const split = await still(() => page.locator('.difftab').getByRole('radio', { name: 'Split' }).click());
    const unified = await still(() => page.locator('.difftab').getByRole('radio', { name: 'Unified' }).click());
    console.log(`all drawn: the page still for ${back} ms on the way back to Diff, ${split} ms for Split, ${unified} ms for Unified`);
    if (back > BACK_MS) fail(`the way back to the Diff tab held the page for ${back} ms`);
    const collapse = Date.now();
    await button(page, 'Collapse all').click();
    if ((await openFiles(page)).length) fail('Collapse all left files open');
    console.log(`Collapse all: ${Date.now() - collapse} ms`);
    await page.evaluate(() => void ((window as unknown as { stop: boolean }).stop = true));

    // Over the limit: files only, and the one pressed says why.
    await openBead(page, over);
    await tab(page, 'Files').click();
    await item(page, 'file-150.ts').click();
    await expectAt(page, 'pkg/part-10/file-150.ts', 'over the limit');
    if (!(await page.locator('[data-diff-file="pkg/part-10/file-150.ts"]').getByText('This diff is too large to show here.').isVisible())) fail('a file over the limit does not say why it has no code');
    if (await button(page, 'Expand all').isEnabled()) fail('Expand all can be pressed with no code');
    console.log('AT-8: over the limit both list the files, and the one pressed says why it has no code');

    // AT-7: a live terminal behind the Diff tab.
    await tab(page, 'Story').click();
    await openBead(page, build);
    await button(page, 'Start session').click();
    await shows(page, 'LINE-200');
    hostPid = readHostFile(hostFile(hostDir(s.configDir, { STRAND_DEV: '1' }, 'linux')))?.pid ?? fail('no host.json after the session started');
    const pid = Number(readFileSync(s.marker, 'utf8'));
    await page.waitForTimeout(600);
    await page.evaluate(() => void ((document.querySelector('.detail .xterm') as unknown as { e2e: boolean }).e2e = true));
    const kept = () => page.evaluate(() => (document.querySelector('.detail .xterm') as unknown as { e2e?: boolean } | null)?.e2e === true);
    const sizes = async () => (await screen(page)).match(/SIZE-\d+x\d+/g) ?? [];
    /** The rows and columns on screen fill the pane, as the program last heard. */
    const fits = async (what: string) => {
      const g = await page.locator('.detail .termhost').evaluate((h) => {
        const rows = h.querySelector('.xterm-rows')!;
        const line = rows.firstElementChild!.getBoundingClientRect().height;
        const c = getComputedStyle(h);
        return { rows: rows.childElementCount, room: Math.floor((h.clientHeight - parseFloat(c.paddingTop) - parseFloat(c.paddingBottom)) / line) };
      });
      if (g.rows !== g.room || g.rows < 5) fail(`${what}: the terminal has ${g.rows} rows and room for ${g.room}`);
      return g.rows;
    };
    await fits('at the start');
    const said = await sizes();
    const seen = await screen(page);
    await tab(page, 'Diff').click();
    await page.getByText('This bead has no branch yet.').waitFor({ timeout: 20_000 });
    await page.waitForTimeout(500);
    if (await page.locator('.detail .termhost').isVisible()) fail('the terminal shows over the diff');
    await tab(page, 'Session').click();
    await page.waitForTimeout(500);
    if ((await screen(page)) !== seen) fail(`the terminal's screen changed behind the Diff tab:\n${await screen(page)}`);
    if (!(await page.evaluate(() => !!document.activeElement?.closest('.detail .xterm')))) fail('a press on Session does not go on into the live terminal');
    // Output that comes while it is hidden, and a change of size meanwhile.
    await page.keyboard.press('q');
    await tab(page, 'Diff').click();
    const terminal = (JSON.parse((await api(page, '/api/terminals')).text) as { terminals: { id: string }[] }).terminals[0]!.id;
    await page.evaluate((t) => {
      const ws = new WebSocket(`${location.origin.replace('http', 'ws')}/api/terminals/${t}/io`);
      ws.onopen = () => (ws.send(JSON.stringify({ type: 'input', data: 'W' })), setTimeout(() => ws.close(), 500));
    }, terminal);
    await page.waitForTimeout(800);
    await tab(page, 'Session').click();
    await shows(page, 'KEY-57');
    if ((await sizes()).join() !== said.join()) fail(`the program was given the sizes ${(await sizes()).join()} by a look at the diff`);
    await tab(page, 'Diff').click();
    await button(page, 'Expand').click();
    await page.setViewportSize({ width: 1100, height: 760 });
    await page.waitForTimeout(500);
    await tab(page, 'Session').click();
    await page.waitForTimeout(700);
    const rowsNow = await fits('after the drawer and the window changed behind the diff');
    const heard = (await sizes()).slice(said.length);
    if (heard.length !== 1 || !heard[0]!.endsWith(`x${rowsNow}`)) fail(`one new size was due with ${rowsNow} rows, and the program heard ${heard.join() || 'none'}`);
    await page.setViewportSize(WIDE);
    await button(page, 'Shrink').click();
    await page.waitForTimeout(600);
    await page.keyboard.press('Escape');
    if (!(await kept()) || Number(readFileSync(s.marker, 'utf8')) !== pid) fail('the terminal or claude was made again');
    process.kill(pid, 0);
    // Scrolled back, it stays there.
    await page.locator('.detail .termhost').hover();
    await page.mouse.wheel(0, -900);
    await page.waitForTimeout(400);
    const top = (await screen(page)).split('\n')[0];
    await tab(page, 'Diff').click();
    await tab(page, 'Session').click();
    await page.waitForTimeout(500);
    if ((await screen(page)).split('\n')[0] !== top) fail(`scrolled back to ${top}, the terminal is now at ${(await screen(page)).split('\n')[0]}`);
    // Claude waits: the Session tab says so over the diff.
    await page.route(`**/api/beads/${build}`, async (r) => {
      const answer = await r.fetch();
      await r.fulfill({ response: answer, json: { ...((await answer.json()) as object), needsYou: true } });
    });
    await openBead(page, kinds);
    await openBead(page, build);
    await tab(page, 'Diff').click();
    if (!(await tab(page, 'Session').getByText('Needs you').isVisible())) fail('the Session tab does not say that Claude waits');
    await shot(page, 'needs-you');
    await page.unroute(`**/api/beads/${build}`);
    await openBead(page, kinds);
    await openBead(page, build);
    if ((await tab(page, 'Session').getAttribute('aria-selected')) !== 'true') fail('a bead left on Diff does not open on its session again');
    await shows(page, 'LINE-200');
    // The arrow keys show a tab and stay on it.
    await tab(page, 'Session').focus();
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('ArrowLeft');
    if ((await page.evaluate(() => document.activeElement?.getAttribute('role'))) !== 'tab') fail('an arrow key on the tabs goes into the terminal');
    // F6 round the panes with the diff up does not get lost in the hidden terminal.
    await tab(page, 'Diff').click();
    for (let i = 0; i < 2; i++) await page.keyboard.press('F6');
    if (!(await page.evaluate(() => !!document.activeElement?.closest('.detail')))) fail('F6 does not come back to the drawer');
    // The Sessions menu wants the session, so it takes the place of the diff.
    await page.getByRole('button', { name: /^Sessions/ }).click();
    await page.getByRole('menuitem', { name: new RegExp(build.replace(/\./g, '\\.')) }).click();
    await until('the focus in the terminal', 5_000, async () => ((await page.evaluate(() => !!document.activeElement?.closest('.detail .xterm'))) ? true : undefined));
    console.log(`AT-7: the same claude (pid ${pid}), terminal, screen and size behind the Diff tab; output that came meanwhile is there; one new size (${heard[0]}) after the drawer changed; the Sessions menu shows the session`);

    // A session that starts elsewhere while the Diff tab shows: never told xterm's own 80 x 24.
    await openBead(page, specify);
    await tab(page, 'Diff').click();
    const started = await api(page, `/api/beads/${specify}/session`, { method: 'POST', body: { mode: 'work' } });
    if (started.status !== 201) fail(`session start answered ${started.status}: ${started.text}`);
    await page.locator('.detail .xterm').waitFor({ state: 'attached', timeout: 30_000 });
    await page.waitForTimeout(1500);
    await tab(page, 'Session').click();
    await shows(page, 'LINE-200');
    await page.waitForTimeout(700);
    await fits('a terminal that was made behind the diff');
    if ((await sizes()).length > 1 || (await sizes()).some((x) => x === 'SIZE-80x24')) fail(`it was given ${(await sizes()).join()}`);
    console.log(`A session started behind the Diff tab fits when it shows (${(await sizes()).join() || 'no new size'})`);

    // A full-screen program that already has the pane's size: a terminal made out of sight must not replay it at another.
    writeFileSync(path.join(s.box, 'stand-in.mjs'), FULL_SCREEN(s.marker));
    const sockets: string[] = [];
    page.on('websocket', (w) => sockets.push(w.url()));
    await page.setViewportSize({ width: 1920, height: 1080 });
    await openBead(page, verify);
    const full = await api(page, `/api/beads/${verify}/session`, { method: 'POST', body: { mode: 'work' } });
    if (full.status !== 201) fail(`session start answered ${full.status}: ${full.text}`);
    const fullId = (JSON.parse(full.text) as { terminal: { id: string } }).terminal.id;
    await page.evaluate(() => void dispatchEvent(new Event('strand:changed')));
    await page.locator('.detail .xterm').waitFor({ timeout: 30_000 });
    const big = await expectDrawn(page, 'on screen');
    if (Number(big.split('x')[0]) <= 80 || Number(big.split('x')[1]) <= 24) fail(`the pane is no larger than 80x24: ${big}`);
    const hidden = async (what: string) => {
      await page.locator('.detail .xterm').waitFor({ state: 'attached', timeout: 30_000 });
      await page.waitForTimeout(700);
      if (sockets.length) fail(`${what}: a terminal that has not been on screen is connected`);
    };
    const panel = (name: string) => page.locator('.panelbar').getByRole('button', { name, exact: true });
    await openBead(page, kinds);
    await panel('Collapse').click();
    sockets.length = 0;
    await page.evaluate((h) => void (location.hash = h), `#/board?bead=${verify}`);
    await hidden('behind a collapsed drawer');
    await panel('Expand').click();
    await expectDrawn(page, 'opened behind a collapsed drawer');
    await panel('Collapse').click();
    sockets.length = 0;
    await page.reload();
    await hidden('after a reload with the drawer collapsed');
    await panel('Expand').click();
    await expectDrawn(page, 'after a reload with the drawer collapsed');
    for (let i = 0; i < 2; i++) {
      sockets.length = 0;
      await page.reload();
      await tab(page, 'Diff').click();
      await page.locator('.detail .xterm').waitFor({ state: 'attached', timeout: 30_000 });
      await page.waitForTimeout(700);
      await tab(page, 'Session').click();
      await expectDrawn(page, 'Diff pressed at once after a reload');
    }
    // It ends before it is shown: the pane says so when it is.
    await panel('Collapse').click();
    sockets.length = 0;
    await page.reload();
    await hidden('before the end');
    const stopped = await api(page, `/api/terminals/${fullId}`, { method: 'DELETE' });
    if (stopped.status >= 300) fail(`stop answered ${stopped.status}: ${stopped.text}`);
    await page.waitForTimeout(1000);
    await panel('Expand').click();
    await page.locator('.detail').getByText(/^Session ended/).waitFor({ timeout: 10_000 });
    console.log(`AT-7: a full-screen program of ${big} is whole in a terminal made behind a collapsed drawer, after a reload, and behind the Diff tab; it connects when it first shows, and an end before that is told`);
    // A manager chat that is only its bar, in a narrow window with a bead open: the same, and it takes no focus when room comes.
    await page.setViewportSize(WIDE);
    await page.getByRole('button', { name: 'Workspace chat', exact: true }).click();
    await page.mouse.move(700, 300);
    await page.locator('.chatpane').waitFor();
    await page.setViewportSize(NARROW);
    await panel('Expand').click();
    await page.locator('.chatpane.chatbar').waitFor();
    sockets.length = 0;
    const chat = await api(page, '/api/chats/workspace/session', { method: 'POST', body: { mode: 'start' } });
    if (chat.status !== 201) fail(`chat start answered ${chat.status}: ${chat.text}`);
    await page.evaluate(() => void dispatchEvent(new Event('strand:changed')));
    await page.locator('.chatpane .xterm').waitFor({ state: 'attached', timeout: 30_000 });
    await page.waitForTimeout(700);
    if (sockets.length) fail('a chat that has not been on screen is connected');
    await tab(page, 'Story').focus();
    await page.setViewportSize(WIDE);
    await expectDrawn(page, 'a chat that was only its bar', '.chatpane');
    if ((await page.evaluate(() => document.activeElement?.getAttribute('role'))) !== 'tab') fail('a chat that gets room takes the focus');
    await page.getByRole('button', { name: 'Close the chat panel' }).click();
    console.log('AT-7: a chat that starts behind its bar connects when it has room, and leaves the focus');

    // Folded details, a low drawer, a narrow window, the chat beside it.
    await openBead(page, kinds);
    await tab(page, 'Diff').click();
    await button(page, 'Hide details').click();
    await page.locator('[data-diff-file="src/ui/item2.ts"] [data-diff-name]').click();
    await drawn(page, 'src/ui/item2.ts');
    await expectWindowFit(page, 'details hidden');
    await shot(page, 'details-hidden');
    await button(page, 'Show details').click();
    for (const [name, size, key] of [['narrow', NARROW, undefined], ['low', WIDE, 'Home'], ['narrow-low', { width: 640, height: 500 }, undefined]] as const) {
      await page.setViewportSize(size);
      await page.waitForTimeout(300);
      if (key) {
        await page.getByRole('separator', { name: 'Height of the bead drawer' }).focus();
        await page.keyboard.press(key);
      }
      await tab(page, 'Files').click();
      await item(page, 'item10.ts').click();
      await expectAt(page, 'src/ui/item10.ts', name);
      await expectWindowFit(page, name);
      const cut = await page.evaluate(() => [...document.querySelectorAll('.detail, .left, .session, .difftab, .difftab .dbody, .pbody')].filter((e) => e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== 'hidden').map((e) => e.className));
      if (cut.length) fail(`${name}: ${cut.join(', ')} scrolls sideways`);
      await shot(page, `pressed-${name}`);
      // The way back to the session is on screen.
      if (!(await tab(page, 'Session').evaluate((e) => { const b = e.getBoundingClientRect(); return e.contains(document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)); }))) fail(`${name}: the Session tab is out of view`);
      await tab(page, 'Session').click();
      await tab(page, 'Diff').click();
      await page.waitForTimeout(300);
      const back = await page.locator('[data-diff-file="src/ui/item10.ts"]').evaluate((e) => e.getBoundingClientRect().top);
      const box = await page.locator('.pbody').evaluate((e) => e.getBoundingClientRect());
      if (back < box.top - 1 || back > box.bottom) fail(`${name}: the Diff tab lost its place after a look at the session (${Math.round(back)} in ${Math.round(box.top)} to ${Math.round(box.bottom)})`);
    }
    await page.setViewportSize(WIDE);
    await page.getByRole('separator', { name: 'Height of the bead drawer' }).dblclick({ position: { x: 4, y: 4 } });
    console.log('Folded details, a low drawer and a narrow window: a press shows the file, the tabs stay in reach and keep their place');

    // The three themes.
    await button(page, 'Expand').click();
    await tab(page, 'Files').click();
    await item(page, 'item10.ts').click();
    for (const theme of ['light', 'dark', 'contrast']) {
      await page.evaluate((t) => (document.documentElement.classList.remove('dark', 'contrast'), document.documentElement.classList.add(...({ light: [], dark: ['dark'], contrast: ['dark', 'contrast'] } as Record<string, string[]>)[t]!)), theme);
      await page.setViewportSize(WIDE);
      await page.waitForTimeout(300);
      await shot(page, `both-${theme}`);
      await page.setViewportSize(NARROW);
      await page.waitForTimeout(300);
      await tree(page).scrollIntoViewIfNeeded();
      await shot(page, `narrow-${theme}`);
    }
    await page.setViewportSize(WIDE);
    await page.emulateMedia({ forcedColors: 'active' });
    await shot(page, 'both-forced');
    // A border grows over a moment.
    const edge = () => tree(page).locator('[aria-current]').evaluate((e) => parseFloat(getComputedStyle(e).borderTopWidth));
    await until('a thick border on the current file in a contrast theme of Windows', 5_000, async () => ((await edge()) >= 3 ? true : undefined));
    await page.emulateMedia({ forcedColors: 'none' });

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
  console.log('PASS: the Files tab, the Diff tab and the terminal behind it');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
