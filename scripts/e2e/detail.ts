/**
 * End-to-end check (Linux): the bead detail's layout, tabs, Markdown and relation chips, in the desktop app.
 *
 *   npm run test:browser          (builds the UI first)
 *   node scripts/e2e/detail.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout (the electron dev binary with the repo as its app) in a sandbox through
 * Playwright, with the demo workspace seeded, extra cards so the board overflows, a Markdown story and a risk table
 * spec. The window is 1280x800. Set STRAND_E2E_SHOTS to a folder to keep screenshots. Needs a display, bd on PATH
 * and git. The sandbox is removed on a pass and kept for inspection on a failure.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostDir, hostFile } from '../../src/host/paths.ts';
import { ROOT, api, fail, launchApp, quitApp, run, sandbox, stopHost, type Launched } from './sandbox.ts';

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

type Overflow = { doc: boolean; scrolling: string[] };

/** Every visible element that shows a vertical scroll bar now, and whether the document itself scrolls. */
function overflowing(page: Page): Promise<Overflow> {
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
        scrolling.push(el.closest('.termhost') ? 'terminal' : el.classList.contains('board') ? 'board' : el.classList.contains('dbody') ? 'tab body' : name(el));
      }
    }
    const d = document.scrollingElement!;
    return { doc: d.scrollHeight > d.clientHeight + 1, scrolling: [...new Set(scrolling)] };
  });
}

function expectOnly(what: string, o: Overflow, allowed: RegExp): void {
  if (o.doc) fail(`${what}: the document scrolls`);
  const extra = o.scrolling.filter((s) => !allowed.test(s));
  if (extra.length) fail(`${what}: unexpected scroll bars on ${extra.join(', ')}`);
  console.log(`${what}: scroll bars only on ${o.scrolling.join(', ') || 'nothing'}`);
}

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: path.join(dir, `${name}.png`) });
}

async function openBead(page: Page, id: string): Promise<void> {
  await page.evaluate((h) => void (location.hash = h), `#/board/${encodeURIComponent(id)}`);
  await page.locator(`section[aria-label="Bead ${id}"] .panelbar`).waitFor({ timeout: 20_000 });
  await page.waitForTimeout(300);
}

const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const panel = (page: Page) => page.locator('[role="tabpanel"][data-state="active"]');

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
    const { specify, build } = ids as Record<string, string>;
    const tracker = path.join(s.ws, 'tracker');
    for (let i = 1; i <= FILLERS; i++) await run('bd', ['create', `Filler card ${i}`, '--type', 'task', '--priority', '3'], s.env, tracker);
    await run('bd', ['dep', 'add', build, specify], s.env, tracker);

    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(1280, 800));
    const dialogs: string[] = [];
    page.on('dialog', (d) => {
      dialogs.push(d.message());
      void d.dismiss().catch(() => undefined);
    });

    // The Markdown story and the risk table spec, through the same API the edit form uses.
    const cur = JSON.parse((await api(page, `/api/beads/${specify}`)).text) as { version: string };
    const put = await api(page, `/api/beads/${specify}`, { method: 'PUT', body: { version: cur.version, description: STORY, design: SPEC } });
    if (put.status !== 200) fail(`editing ${specify} answered ${put.status}: ${put.text}`);

    // AT-5: the tabs, their content and Edit.
    await openBead(page, specify);
    const names = await page.getByRole('tablist', { name: 'Bead' }).getByRole('tab').allInnerTexts();
    if (names.join('|') !== 'Story|Criteria|Spec|Activity|Artefacts') fail(`tabs read ${names.join('|')}`);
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
    console.log('AT-5: tabs Story|Criteria|Spec|Activity|Artefacts; Edit on the first three; Approve spec on Criteria');

    // AT-5: Edit opens the edit sheet over the tab, which stays as it is behind it.
    for (const t of ['Story', 'Spec']) {
      await tab(page, t).click();
      await edit.click();
      await page.locator('#eb-title').waitFor({ timeout: 10_000 });
      // The modal sheet hides the page from the accessibility tree, so the tab is found by CSS here.
      if ((await page.locator('[role="tab"][aria-selected="true"]').textContent()) !== t) fail(`opening Edit left ${t}`);
      if (!(await panel(page).textContent())?.includes(t === 'Story' ? 'Why' : 'Spec · gwt')) fail(`the ${t} tab emptied behind the edit sheet`);
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
      await page.locator('#eb-title').waitFor({ state: 'detached', timeout: 10_000 });
    }
    if (dialogs.length) fail(`an unchanged edit asked before closing: ${dialogs.join(' / ')}`);
    await tab(page, 'Story').click();
    console.log('AT-5: Edit opens the sheet from Story and Spec, with the tab kept behind it');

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
    expectOnly('AT-1 (no terminal)', await overflowing(page), /^(board|tab body)$/);
    await shot(page, 'drawer-open');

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
    expectOnly('AT-1 (terminal open)', await overflowing(page), /^(board|tab body|terminal)$/);
    await shot(page, 'terminal');
    await page.getByRole('button', { name: 'Expand', exact: true }).click();
    await page.waitForTimeout(400);
    const wide = await fill();
    if (wide.scrolls || wide.gap > 60 || wide.height < normal.height + 100) fail(`Expand: ${JSON.stringify({ normal, wide })}`);
    await shot(page, 'terminal-expanded');
    await page.getByRole('button', { name: 'Shrink', exact: true }).click();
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
      const board = document.querySelector('.board')!;
      const bar = document.querySelector('.panelbar')!.getBoundingClientRect();
      return {
        mainScrolls: main.scrollHeight > main.clientHeight + 1,
        boardScrolls: board.scrollHeight > board.clientHeight + 1,
        overlap: board.getBoundingClientRect().bottom - bar.top,
        barGap: main.getBoundingClientRect().bottom - bar.bottom,
      };
    });
    if (collapsed.mainScrolls) fail('collapsed: the board view scrolls');
    if (!collapsed.boardScrolls) fail(`collapsed: the board does not overflow with ${FILLERS} extra cards, so the check proves nothing`);
    if (collapsed.overlap > 1 || collapsed.barGap > 1) fail(`collapsed: the board and the panel bar do not fit: ${JSON.stringify(collapsed)}`);
    expectOnly('AT-2', await overflowing(page), /^board$/);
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
  console.log('PASS: bead detail layout, tabs, Markdown and relations');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
