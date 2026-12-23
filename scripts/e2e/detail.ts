/**
 * End-to-end check (Linux): the bead detail's layout, tabs, Markdown, relation chips and diff, in the desktop app.
 *
 *   npm run test:browser          (builds the UI first)
 *   node scripts/e2e/detail.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout (the electron dev binary with the repo as its app) in a sandbox through
 * Playwright, with the demo workspace seeded, extra cards so the board overflows, a Markdown story and a risk table
 * spec. The window is 1280x800. Set STRAND_E2E_SHOTS to a folder to keep screenshots. Needs a display, bd on PATH
 * and git. The sandbox is removed on a pass and kept for inspection on a failure.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { LEAVE_DRAFT } from '../../ui/src/lib/route.ts';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostDir, hostFile } from '../../src/host/paths.ts';
import { ROOT, answerQuestions, api, expectWindowFit, fail, launchApp, quitApp, run, sandbox, stopHost, until, wordsOf, type Launched } from './sandbox.ts';

const STORY = `## Why

Buyers **filter** orders and want them in a spreadsheet. See [the guide](https://example.com/guide) and \`orders.csv\`.

- one
- two

<b>raw</b><script>window.__strandE2E = 1</script>

[bad link](javascript:alert(1))
`;

const SPEC = [
  '| Risk | Likelihood | Impact | Mitigation |',
  '|---|---|---|---|',
  '| Leak | low | High | Encrypt at rest |',
  '| Slow | Medium | medium/high | Stream |',
  '',
  ...Array.from({ length: 14 }, (_, i) => `Line ${i + 1} of the scenarios.`),
  '',
  'TAIL-MARKER',
].join('\n');

const FILLERS = 24;

/** Every visible element that shows a vertical scroll bar now. */
function overflowing(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const name = (el: Element) => {
      const cls = [...el.classList].slice(0, 3).join('.');
      const slot = el.getAttribute('data-slot');
      return `${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}${slot ? `[data-slot=${slot}]` : ''}`;
    };
    const scrolling: string[] = [];
    for (const el of document.querySelectorAll('*')) {
      const cs = getComputedStyle(el);
      // A collapsed drawer keeps its parts laid out but hidden: their scroll bars are not shown.
      if (cs.visibility === 'hidden' || el.closest('[inert]')) continue;
      const y = cs.overflowY;
      if ((y === 'auto' || y === 'scroll') && el.clientHeight > 0 && el.scrollHeight > el.clientHeight + 1) {
        // The places allowed to scroll go by name: the board, the tab body and the terminal's own scrollback.
        scrolling.push(el.closest('.termhost') ? 'terminal' : el.classList.contains('board') ? 'board' : el.classList.contains('dbody') ? 'tab body' : el.classList.contains('sessiontab') ? 'session tab' : el.classList.contains('difftab') ? 'diff tab' : name(el));
      }
    }
    return [...new Set(scrolling)];
  });
}

/** The app fills the window, and only what is allowed to scroll does. */
async function expectOnly(page: Page, what: string, allowed: RegExp): Promise<void> {
  await expectWindowFit(page, what);
  const scrolling = await overflowing(page);
  const extra = scrolling.filter((s) => !allowed.test(s));
  if (extra.length) fail(`${what}: unexpected scroll bars on ${extra.join(', ')}`);
  console.log(`${what}: scroll bars only on ${scrolling.join(', ') || 'nothing'}`);
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
}

async function openBead(page: Page, id: string): Promise<void> {
  await page.evaluate((h) => void (location.hash = h), `#/board/${encodeURIComponent(id)}`);
  await page.locator(`section[aria-label^="Bead ${id}:"] .panelbar`).waitFor({ timeout: 20_000 });
  await page.waitForTimeout(300);
}

const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const panel = (page: Page) => page.locator('.left [role="tabpanel"][data-state="active"]');

/** Each drawn file: its name, status, counts and lines, read from the renderer's shadow root. */
function diffFiles(page: Page) {
  return page.locator('[data-diff-file]').evaluateAll((els) =>
    els.map((el) => {
      const roots = [...el.querySelectorAll('diffs-container')].map((c) => c.shadowRoot!);
      const all = (sel: string) => roots.flatMap((r) => [...r.querySelectorAll<HTMLElement>(sel)]);
      return {
        path: el.getAttribute('data-diff-file')!,
        head: (el.querySelector('h4')!.parentElement as HTMLElement).innerText.replace(/\s+/g, ' ').trim(),
        text: all('[data-line]').map((l) => l.textContent).join('\n'),
        colours: new Set(all('[data-line] span').map((x) => getComputedStyle(x).color)).size,
        split: roots.some((r) => r.querySelector('[data-diff-type="split"]') !== null),
        elements: all('[data-line] img, [data-line] script').length,
      };
    }),
  );
}

/** The Diff tab beside the session (files.ts has the rest of it): a bead with no branch, a seeded branch, uncommitted changes, unified and split, and the three themes. */
async function checkDiff(page: Page, resize: (width: number) => Promise<void>, o: { noBranch: string; withBranch: string; repo: string }): Promise<void> {
  const foreign: string[] = [];
  const own = new URL(page.url()).origin;
  page.on('request', (r) => {
    if (!r.url().startsWith(own) && !/^(data|blob):/.test(r.url())) foreign.push(r.url());
  });
  // The text is drawn first and coloured when its grammar has loaded.
  const drawn = (file: string) =>
    page.waitForFunction(
      (f) => {
        const spans = [...document.querySelectorAll('[data-diff-file]')].filter((e) => e.getAttribute('data-diff-file') === f).flatMap((e) => [...e.querySelectorAll('diffs-container')]).flatMap((c) => [...c.shadowRoot!.querySelectorAll('[data-line] span')]);
        return new Set(spans.map((x) => getComputedStyle(x).color)).size > 2;
      },
      file,
      { timeout: 20_000 },
    );

  await openBead(page, o.noBranch);
  const beside = page.locator('.difftab');
  const everyFile = () => page.getByRole('button', { name: 'Expand all', exact: true }).click({ timeout: 20_000 });
  await tab(page, 'Diff').click();
  await beside.getByText('This bead has no branch yet.').waitFor({ timeout: 20_000 });
  if (await beside.getByRole('alert').count()) fail('a bead with no branch shows an error');
  console.log('Diff AT-6: a bead with no branch says so');

  await openBead(page, o.withBranch);
  await tab(page, 'Diff').click();
  await everyFile();
  await drawn('src/orders.ts');
  const files = await diffFiles(page);
  const heads = files.map((f) => f.head);
  const want = ['docs/old-export.md deleted 0 added 1 removed', 'docs/api.md → docs/orders-api.md renamed 0 added 0 removed', 'docs/pages.png added binary', 'src/orders.ts modified 7 added 3 removed'];
  const plain = (h: string) => h.replace(/[+−]\d+ ?/g, '').replace(/\s+/g, ' ');
  if (heads.map(plain).join('|') !== want.join('|')) fail(`the branch's files read ${heads.map(plain).join(' | ')}`);
  const code = files.find((f) => f.path === 'src/orders.ts')!;
  if (!code.text.includes('const PAGE_SIZE = 100;') || code.colours < 4 || code.split) fail(`src/orders.ts is not highlighted unified code: ${JSON.stringify(code)}`);
  if (files.some((f) => f.path === 'notes.txt')) fail('the branch shows an uncommitted file');
  await expectOnly(page, 'Diff', /^(board|tab body)$/);
  await shot(page, 'diff-unified');
  await page.getByRole('radio', { name: 'Split', exact: true }).click();
  await page.waitForFunction(() => [...document.querySelectorAll('diffs-container')].some((c) => c.shadowRoot?.querySelector('[data-diff-type="split"]')), undefined, { timeout: 10_000 });
  await shot(page, 'diff-split');
  await page.getByRole('radio', { name: 'Unified', exact: true }).click();
  console.log(`Diff AT-4: ${heads.length} files with name, status and counts; src/orders.ts in ${code.colours} colours; unified and split`);

  // Text from the repo is text: a file that is all markup draws no element and runs nothing.
  writeFileSync(path.join(o.repo, 'evil <b>.html'), '<img src=x onerror="window.__strandE2E = 1"><script>window.__strandE2E = 1</script>\n</pre></template><img src=y onerror="window.__strandE2E = 1">\n');
  await page.getByRole('radio', { name: 'Uncommitted', exact: true }).click();
  await beside.getByText(/Other beads worked on in this folder share them/).waitFor({ timeout: 20_000 });
  await everyFile();
  await drawn('evil <b>.html');
  await page.waitForTimeout(500);
  const mine = await diffFiles(page);
  if (mine.map((f) => f.path).join('|') !== 'evil <b>.html|notes.txt') fail(`uncommitted files read ${mine.map((f) => f.path).join(' | ')}`);
  if (mine[0]!.elements || !mine[0]!.text.includes('<script>window') || (await page.evaluate(() => (window as unknown as { __strandE2E?: number }).__strandE2E)) !== undefined) fail(`markup in a diff was rendered or run: ${JSON.stringify(mine[0])}`);
  await shot(page, 'diff-uncommitted');
  rmSync(path.join(o.repo, 'evil <b>.html'));
  console.log('Diff AT-3: uncommitted shows new files and says they are shared; markup in a file stays text');

  // The colours on screen in each theme, read where the renderer puts them.
  const seen: string[] = [];
  for (const theme of ['light', 'dark', 'contrast']) {
    await page.evaluate((t) => localStorage.setItem('strand.theme', t), theme);
    await page.reload();
    await openBead(page, o.withBranch);
    await tab(page, 'Diff').click();
    await everyFile();
    await drawn('src/orders.ts');
    const c = await page.evaluate(() => {
      const root = document.querySelector('[data-diff-file="src/orders.ts"] diffs-container')!.shadowRoot!;
      const css = (sel: string) => getComputedStyle(root.querySelector(sel)!);
      const page = getComputedStyle(document.body);
      const keyword = [...root.querySelectorAll<HTMLElement>('[data-line] span')].find((x) => x.childElementCount === 0 && /^(export|const)$/.test(x.textContent!.trim()));
      const token = (name: string) => {
        const probe = document.body.appendChild(document.createElement('i'));
        probe.style.backgroundColor = getComputedStyle(document.querySelector('.diffcode')!).getPropertyValue(name);
        const v = getComputedStyle(probe).backgroundColor;
        probe.remove();
        return v;
      };
      return {
        tokens: [token('--diff-added'), token('--diff-removed')].join(),
        bg: css('pre').backgroundColor,
        text: css('pre').color,
        added: css('[data-line][data-line-type*="addition"]').backgroundColor,
        removed: css('[data-line][data-line-type*="deletion"]').backgroundColor,
        pageBg: page.backgroundColor,
        pageText: page.color,
        keyword: keyword && getComputedStyle(keyword).color,
      };
    });
    if (!c.keyword) fail(`${theme}: no keyword is coloured`);
    if (c.bg !== c.pageBg || c.text !== c.pageText) fail(`${theme}: the diff is not on the page's colours: ${JSON.stringify(c)}`);
    if (new Set([c.bg, c.added, c.removed]).size !== 3 || `${c.added},${c.removed}` !== c.tokens) fail(`${theme}: added and removed lines do not stand out: ${JSON.stringify(c)}`);
    seen.push(JSON.stringify([c.bg, c.added, c.removed, c.keyword]));
    await page.locator('[data-diff-file="src/orders.ts"]').scrollIntoViewIfNeeded();
    await page.getByRole('button', { name: 'Expand', exact: true }).click();
    await page.waitForTimeout(300);
    await shot(page, `diff-${theme}`);
    await resize(820);
    await page.locator('[data-diff-file="src/orders.ts"]').scrollIntoViewIfNeeded();
    await shot(page, `diff-${theme}-narrow`);
    await resize(1280);
    await page.getByRole('button', { name: 'Shrink', exact: true }).click();
    console.log(`Diff AT-8 ${theme}: page ${c.bg}, added ${c.added}, removed ${c.removed}, keyword ${c.keyword}`);
  }
  if (new Set(seen).size !== 3) fail('two themes draw the diff in the same colours');
  await page.evaluate(() => localStorage.removeItem('strand.theme'));
  await page.reload();
  if (foreign.length) fail(`the diff asked another origin: ${foreign.join(', ')}`);
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:browser does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  let ok = false;
  let launched: Launched | undefined;
  let hostPid: number | undefined;
  try {
    // Seed: the demo, a long board, and a bead that is both blocked and blocking.
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const ids = Object.fromEntries([...(/^Beads: (.*)$/m.exec(seeded)?.[1] ?? fail(`no ids in the seed output:\n${seeded}`)).matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
    const { specify, build, verify } = ids as Record<string, string>;
    const tracker = path.join(s.ws, 'tracker');
    for (let i = 1; i <= FILLERS; i++) await run('bd', ['create', `Filler card ${i}`, '--type', 'task', '--priority', '3'], s.env, tracker);
    await run('bd', ['dep', 'add', build, specify], s.env, tracker);

    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    const resize = async (width: number) => {
      await app.evaluate(({ BrowserWindow }, w) => BrowserWindow.getAllWindows()[0]!.setContentSize(w, 800), width);
      await page.waitForTimeout(300);
    };
    await resize(1280);
    const dialogs: string[] = [];
    let leave = false;
    answerQuestions(page, () => leave, (words) => dialogs.push(words));

    // The Markdown story and the risk table spec, through the same API the edit form uses.
    const cur = JSON.parse((await api(page, `/api/beads/${specify}`)).text) as { version: string };
    const put = await api(page, `/api/beads/${specify}`, { method: 'PUT', body: { version: cur.version, description: STORY, design: SPEC } });
    if (put.status !== 200) fail(`editing ${specify} answered ${put.status}: ${put.text}`);

    // AT-5: the tabs, their content and Edit.
    await openBead(page, specify);
    const names = await page.getByRole('tablist', { name: 'Bead' }).getByRole('tab').allInnerTexts();
    if (names.join('|') !== 'Story|Criteria|Spec|Activity|Artefacts|Files|Review') fail(`tabs read ${names.join('|')}`);
    const edit = page.getByRole('button', { name: 'Edit', exact: true });
    for (const t of ['Story', 'Criteria', 'Spec']) {
      await tab(page, t).click();
      if (!(await edit.isVisible())) fail(`no Edit button on ${t}`);
    }
    await tab(page, 'Criteria').click();
    if (!(await panel(page).getByRole('button', { name: 'Approve spec' }).isVisible())) fail('no Approve spec on Criteria');
    await tab(page, 'Spec').click();
    if (!(await panel(page).getByText('Spec · gwt').isVisible())) fail('the Spec tab does not name its format');
    await tab(page, 'Activity').click();
    if (await edit.isVisible()) fail('Edit shows on Activity');
    console.log('AT-5: tabs Story|Criteria|Spec|Activity|Artefacts|Files|Review; Edit on the first three; Approve spec on Criteria');

    // AT-5: Edit opens the edit sheet over the tab, which stays as it is behind it.
    for (const t of ['Story', 'Spec']) {
      await tab(page, t).click();
      await edit.click();
      await page.locator('#eb-title').waitFor({ timeout: 10_000 });
      // The modal sheet hides the page from the accessibility tree, so the tab is found by CSS here.
      if ((await page.locator('.left [role="tab"][aria-selected="true"]').textContent()) !== t) fail(`opening Edit left ${t}`);
      if (!(await panel(page).textContent())?.includes(t === 'Story' ? 'Why' : 'Spec · gwt')) fail(`the ${t} tab emptied behind the edit sheet`);
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.locator('#eb-title').waitFor({ state: 'detached', timeout: 10_000 });
    }
    if (dialogs.length) fail(`an unchanged edit asked before closing: ${dialogs.join(' / ')}`);
    await tab(page, 'Story').click();
    console.log('AT-5: Edit opens the sheet from Story and Spec, with the tab kept behind it');

    // An unsaved edit asks before the Files tab takes the form away. The sheet covers the page, so the press is sent to the tab.
    await edit.click();
    const title = page.locator('#eb-title');
    const was = await title.inputValue();
    await title.fill(`${was} changed`);
    await page.locator('[role="tab"]', { hasText: 'Files' }).dispatchEvent('mousedown', { button: 0 });
    await until('the question', 5_000, () => dialogs.length || undefined);
    await page.waitForTimeout(300);
    const asked = dialogs.splice(0).join('|');
    if (asked !== wordsOf(LEAVE_DRAFT)) fail(`switching to Files with an unsaved draft asked ${JSON.stringify(asked)}`);
    if ((await page.locator('.left [role="tab"][aria-selected="true"]').textContent()) !== 'Story' || (await title.inputValue()) !== `${was} changed`) fail('refusing to leave did not keep the draft');
    await title.fill(was);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await title.waitFor({ state: 'detached', timeout: 10_000 });
    // The same by a real press, with a change request: No stays on the tab with the focus, Yes goes on to Files with it.
    const onTab = () => page.evaluate(() => (document.activeElement?.matches('[role="tab"][aria-selected="true"]') ? document.activeElement.textContent : `not the tab in use: ${document.activeElement?.outerHTML.slice(0, 80)}`));
    await tab(page, 'Criteria').click();
    await page.getByRole('button', { name: 'Request changes', exact: true }).click();
    const note = page.getByLabel('Change request note');
    await note.fill('Half a thought');
    for (const [yes, want] of [[false, 'Criteria'], [true, 'Files']] as const) {
      leave = yes;
      await tab(page, 'Files').click();
      await until('the question', 5_000, () => dialogs.length || undefined);
      await page.waitForTimeout(500);
      const got = [await onTab(), dialogs.splice(0).length];
      if (got.join() !== [want, 1].join()) fail(`Files with a change request, ${yes ? 'Yes' : 'No'}: focus and questions are ${got.join()}, not ${want},1`);
      if (!yes && (await note.inputValue()) !== 'Half a thought') fail('No lost the change request');
    }
    leave = false;
    await tab(page, 'Story').click();
    console.log('Diff AT-1: switching to Files with an unsaved draft asks first, once, and the focus is on the tab in use after it');

    // AT-6: the story renders as Markdown.
    const story = panel(page);
    // The story is longer than the description's clamp: show all of it.
    if (await story.getByRole('button', { name: 'Show more' }).count()) await story.getByRole('button', { name: 'Show more' }).click();
    const md = await story.evaluate((el) => ({
      heading: [...el.querySelectorAll('h3,h4,h5,h6')].map((h) => h.textContent),
      strong: el.querySelector('strong')?.textContent,
      code: el.querySelector('code')?.textContent,
      items: el.querySelectorAll('li').length,
      link: el.querySelector('a[href="https://example.com/guide"]')?.getAttribute('target'),
      badLinks: [...el.querySelectorAll('a')].filter((a) => !/^https?:/.test(a.getAttribute('href') ?? '')).length,
      bold: el.querySelectorAll('b').length,
      scripts: el.querySelectorAll('script').length,
      text: el.textContent ?? '',
      ran: (window as unknown as { __strandE2E?: number }).__strandE2E,
    }));
    if (!md.heading.includes('Why') || md.strong !== 'filter' || md.code !== 'orders.csv' || md.items !== 2) fail(`the story is not rendered as Markdown: ${JSON.stringify(md)}`);
    if (md.link !== '_blank') fail('the http(s) link is not live');
    if (md.badLinks || !md.text.includes('bad link')) fail('a javascript: link is live, or its text is gone');
    if (md.bold || md.scripts || md.ran !== undefined || !md.text.includes('<b>raw</b>')) fail('raw HTML was rendered or run');
    await shot(page, 'story');
    console.log('AT-6: heading, bold, code, list and a live https link render; raw HTML shows as text; the javascript: link is plain text');

    // AT-7 and AT-8: the risk table and the clamp on Spec.
    await tab(page, 'Spec').click();
    const risks = await panel(page).locator('[data-risk]').evaluateAll((els) => els.map((e) => `${e.getAttribute('data-risk')}:${e.getAttribute('data-variant')}`));
    if (risks.join(',') !== 'low:success,high:destructive,medium:warning,high:destructive') fail(`risk pills read ${risks.join(',')}`);
    if (!(await panel(page).locator('[data-slot="table"]').count())) fail('the risk table is not a shadcn Table');
    console.log(`AT-7: risk cells ${risks.join(', ')}`);
    await shot(page, 'spec');
    const more = panel(page).getByRole('button', { name: 'Show more' });
    if ((await panel(page).textContent())?.includes('TAIL-MARKER')) fail('the long spec is not clamped');
    await more.click();
    if (!(await panel(page).textContent())?.includes('TAIL-MARKER')) fail('Show more did not show the rest');
    await panel(page).getByRole('button', { name: 'Show less' }).click();
    if ((await panel(page).textContent())?.includes('TAIL-MARKER')) fail('Show less did not cut it again');
    console.log('AT-8: the spec is clamped; Show more and Show less toggle the tail');

    // AT-1: drawer open, no stray scroll bars.
    await expectOnly(page, 'AT-1 (no terminal)', /^(board|tab body)$/);
    await shot(page, 'drawer-open');

    await checkDiff(page, resize, { noBranch: specify, withBranch: verify, repo: path.join(s.ws, 'orders-service') });

    // AT-9: Blocked by and Blocks on a bead that is both.
    await openBead(page, build);
    for (const [name, label, icon] of [['Blocked by', 'Waiting on', 'lock'], ['Blocks', 'Holds up', 'arrow-right']] as const) {
      const g = page.getByRole('group', { name, exact: true });
      const text = await g.textContent();
      if (!text?.startsWith(label)) fail(`${name} reads ${text}`);
      if (!(await g.locator(`svg.lucide-${icon}`).count())) fail(`${name} has no ${icon} icon`);
    }
    const tint = await page.getByRole('group', { name: 'Blocked by', exact: true }).locator('span').first().getAttribute('class');
    if (!tint?.includes('text-warning')) fail(`Blocked by is not tinted: ${tint}`);
    // AT-6: a spec written line by line keeps its lines.
    await tab(page, 'Spec').click();
    const breaks = await panel(page).locator('br').count();
    if (breaks < 2) fail(`the Given/When/Then spec lost its line breaks (${breaks} <br>)`);
    console.log(`AT-6: the demo's Given/When/Then spec keeps its ${breaks} line breaks`);
    console.log('AT-9: Blocked by reads Waiting on with a lock in warning; Blocks reads Holds up with an arrow; names keep the bd terms');

    // AT-3: a session's terminal fills the pane, at normal and Expand heights.
    const started = await api(page, `/api/beads/${build}/session`, { method: 'POST', body: { mode: 'work' } });
    if (started.status !== 201) fail(`session start answered ${started.status}: ${started.text}`);
    await page.locator('.termhost').waitFor({ timeout: 30_000 });
    hostPid = readHostFile(hostFile(hostDir(s.configDir, { STRAND_DEV: '1' }, 'linux')))?.pid ?? fail('no host.json for the checkout app after the session started');
    await page.waitForTimeout(500);
    const fill = () =>
      page.evaluate(() => {
        const pane = document.querySelector('.session')!;
        const host = document.querySelector('.termhost')!.getBoundingClientRect();
        return { scrolls: pane.scrollHeight > pane.clientHeight + 1, gap: pane.getBoundingClientRect().bottom - host.bottom, height: host.height };
      });
    const normal = await fill();
    if (normal.scrolls || normal.gap > 60) fail(`normal: the session pane scrolls or the terminal stops short: ${JSON.stringify(normal)}`);
    await expectOnly(page, 'AT-1 (terminal open)', /^(board|tab body|terminal)$/);
    await shot(page, 'terminal');
    await page.getByRole('button', { name: 'Expand', exact: true }).click();
    await page.waitForTimeout(400);
    const wide = await fill();
    if (wide.scrolls || wide.gap > 60 || wide.height < normal.height + 100) fail(`Expand: ${JSON.stringify({ normal, wide })}`);
    await shot(page, 'terminal-expanded');
    await page.getByRole('button', { name: 'Shrink', exact: true }).click();

    // The drawer and the chat at their least and most: the page behind has no scroll bar but the board's. In a drawer
    // too short for them the details and the session scroll.
    await page.getByRole('button', { name: /^Workspace chat/ }).first().click();
    await page.mouse.move(700, 60);
    const edge = (name: string) => page.getByRole('separator', { name });
    const normally = [edge('Height of the bead drawer'), edge('Width of the chat')];
    for (const [width, height] of [[1280, 800], [1280, 500], [905, 800], [640, 800], [640, 500]] as const) {
      await page.setViewportSize({ width, height });
      await page.waitForTimeout(200);
      for (const drawerKey of ['Home', 'End']) {
        for (const chatKey of ['Home', 'End']) {
          const edges = width > 900 ? normally : [page.getByRole('separator')];
          for (const [i, e] of edges.entries()) {
            await e.focus();
            await page.keyboard.press(i ? chatKey : drawerKey);
          }
          await page.waitForTimeout(250);
          const what = `${width}x${height}, drawer ${drawerKey}, chat ${chatKey}`;
          await expectOnly(page, what, /^(board|tab body|terminal|div\.left\..*|div\.pbody.*|session tab|diff tab)$/);
          const sideways = await page.evaluate(() => [...document.querySelectorAll('main, .pagecol, .approw, .detail, .left, .session')].filter((el) => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX !== 'hidden').map((el) => el.className || el.tagName));
          if (sideways.length) fail(`${what}: ${sideways.join(', ')} scrolls sideways`);
        }
      }
      if (width === 640 && height === 800) await shot(page, 'sizes-narrow');
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(200);
    for (const e of normally) await e.dblclick({ position: { x: 4, y: 4 } });
    await page.getByRole('button', { name: 'Close the chat panel' }).click();
    await page.waitForTimeout(300);
    console.log(`AT-3: the terminal fills the pane (${Math.round(normal.height)} px, ${Math.round(wide.height)} px expanded); the pane does not scroll`);

    // AT-4: the recorded sessions are in Activity, not in the session pane.
    await tab(page, 'Activity').click();
    const sessions = page.getByRole('region', { name: 'Sessions' });
    if (!(await sessions.locator('[data-slot="table"]').textContent())?.includes('demo-session-2')) fail('Activity does not list the recorded session');
    const order = await panel(page).evaluate((el) => [...el.querySelectorAll('section h4')].map((h) => h.textContent));
    if (order.join('|') !== 'Sessions|Comments') fail(`Activity sections read ${order.join('|')}`);
    if ((await page.locator('aside.session').textContent())?.includes('demo-session-2')) fail('the session pane still lists sessions');
    console.log('AT-4: sessions listed in Activity above the comments; none in the session pane');

    // AT-2: the drawer collapsed: the board scrolls its long list, nothing else does.
    await page.getByRole('button', { name: 'Collapse', exact: true }).click();
    await page.waitForTimeout(400);
    const collapsed = await page.evaluate(() => {
      const main = document.querySelector('main.boardview')!;
      const col = document.querySelector('.pagecol')!;
      const board = document.querySelector('.board')!;
      const bar = document.querySelector('.panelbar')!.getBoundingClientRect();
      return {
        mainScrolls: main.scrollHeight > main.clientHeight + 1,
        boardScrolls: board.scrollHeight > board.clientHeight + 1,
        overlap: board.getBoundingClientRect().bottom - bar.top,
        barGap: col.getBoundingClientRect().bottom - bar.bottom,
      };
    });
    if (collapsed.mainScrolls) fail('collapsed: the board view scrolls');
    if (!collapsed.boardScrolls) fail(`collapsed: the board does not overflow with ${FILLERS} extra cards, so the check proves nothing`);
    if (collapsed.overlap > 1 || collapsed.barGap > 1) fail(`collapsed: the board and the panel bar do not fit: ${JSON.stringify(collapsed)}`);
    await expectOnly(page, 'AT-2', /^board$/);
    await shot(page, 'collapsed');
    await page.getByRole('button', { name: 'Expand', exact: true }).click();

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
  console.log('PASS: bead detail layout, tabs, Markdown, relations and diff');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
