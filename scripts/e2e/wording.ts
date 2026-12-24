/**
 * End-to-end check (Linux): what the desktop app says, on every page, tab, dialog and menu of the demo workspace.
 *
 *   npm run test:wording           (builds the UI first)
 *   node scripts/e2e/wording.ts    (with dist/ui already built)
 *
 * It reads the texts on screen and the names a screen reader gets, and fails for a stored value (`in_progress`,
 * `gitbutler`, `xhigh`) where its name belongs, for a pill, heading, label or button that starts in lower case, for a
 * word with another name here and for an em dash. What the people of the demo wrote is
 * left out: titles, stories, criteria, specs, comments, branches, ids and paths. The rules are in design/wording.md of
 * the docs repo; `test/wording.test.ts` reads the source. Set STRAND_E2E_SHOTS to a folder to keep screenshots. Needs a
 * display, bd on PATH and git. The sandbox is removed on a pass and kept on a failure.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { SETTINGS_SECTIONS } from '../../ui/src/lib/settings.ts';
import { ROOT, api, fail, launchApp, quitApp, run, sandbox, stopHost, until, type Launched } from './sandbox.ts';

/** Values as they are stored. A person reads their names. */
const STORED = ['in_progress', 'gitbutler', 'xhigh', 'acceptEdits', 'bypassPermissions', 'git-lfs', 'awaiting_approval', 'blocked-by', 'discovered-from', 'plan-mode', 'gherkin', 'ears', 'undefined', 'null', 'NaN', '[object Object]'];
/** Words with another name here. */
const WORDS = /\b(acceptance criteri\w+|user stor(y|ies)|spec body|parent epic|child(ren)?|tickets?|conversations?|director(y|ies)|repositor(y|ies)|merge requests?|TUI|kill(ed)?|waiting on you|waits for you|invalid|malformed|unauthorized)\b|\(s\)|—/i;
/** Names with one spelling, wrong in any other. A command in the text (`claude`, `gh`) is in a monospace font, which is left out. */
const NAMES = ['GitButler', 'GitHub', 'Gitea', 'Claude Code'];

type Said = { kind: 'label' | 'text'; text: string };

/**
 * What is read on screen now. `own` are the texts of the demo's people: an element that holds nothing else is left out,
 * and they are taken out of the others. `label`: it stands alone, so it starts with a capital.
 */
function texts(page: Page, own: string[]): Promise<Said[]> {
  return page.evaluate((own) => {
    const out: { kind: 'label' | 'text'; text: string }[] = [];
    const theirs = (s: string) => {
      let t = s;
      for (const o of own) t = t.split(o).join('\u0001');
      return t.replace(/\s+/g, ' ').trim();
    };
    // Written by a person or a program: the bead's own text, code, paths, a terminal, a diff.
    const LEFT = '.font-mono, code, pre, kbd, .xterm, .markdown, [data-bead-text], .xterm-screen, diffs-container, bdi, textarea, script, style';
    const LABEL = 'h1, h2, h3, h4, h5, h6, th, button, label, legend, a, option, [data-slot="badge"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="tab"], [role="radio"], [data-slot="field-title"]';
    const seen = (el: Element) => (el as HTMLElement).checkVisibility({ opacityProperty: false, visibilityProperty: true });
    for (const el of document.querySelectorAll('body *')) {
      if (el.closest(LEFT) || !seen(el)) continue;
      for (const a of ['aria-label', 'placeholder', 'title', 'alt']) {
        const v = el.getAttribute(a);
        if (v) out.push({ kind: a === 'title' && own.some((o) => v.startsWith(o)) ? 'text' : 'label', text: theirs(v) });
      }
      if (el.matches(LABEL)) out.push({ kind: 'label', text: theirs((el as HTMLElement).innerText ?? '') });
      else if ([...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim())) out.push({ kind: 'text', text: theirs((el as HTMLElement).innerText ?? '') });
    }
    return out;
  }, own);
}

const problems = (s: Said): string[] => {
  const out: string[] = [];
  // A file of the bead's changes, by its path.
  if (/^\S+\/\S+\.\w+$/.test(s.text)) return out;
  if (s.kind === 'label' && /^\p{Ll}/u.test(s.text)) out.push('starts in lower case');
  const word = WORDS.exec(s.text);
  if (word) out.push(`says "${word[0]}"`);
  for (const v of STORED) if (new RegExp(`(^|[^\\w/.-])${v.replace(/[[\]]/g, '\\$&')}($|[^\\w/.-])`).test(s.text)) out.push(`shows the stored value ${v}`);
  for (const name of NAMES) for (const m of s.text.matchAll(new RegExp(`(?<![\\w./-])${name}(?![\\w/.-]\\w)`, 'gi'))) if (m[0] !== name) out.push(`writes ${name} as "${m[0]}"`);
  return out;
};

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:wording does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  let ok = false;
  let launched: Launched | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await page.setViewportSize({ width: 1280, height: 800 });

    // What the demo's people wrote, the longest first.
    const get = async (at: string) => JSON.parse((await api(page, at)).text) as Record<string, unknown>;
    const own = new Set<string>([s.ws, s.home, s.configDir]);
    const { cards } = (await get('/api/board')) as { cards: { id: string; title: string; labels?: string[] }[] };
    if (cards.length < 8) fail(`the demo has ${cards.length} beads on the Board`);
    const collect = (v: unknown, key = ''): void => {
      if (typeof v === 'string') {
        if (/^(id|title|parent|branch|repo|name|user|author|path|sessionId|url|text|evidence|check|description|design|acceptance)$/.test(key) && v.length > 2) own.add(v.replace(/\s+/g, ' ').trim());
      } else if (Array.isArray(v)) v.forEach((x) => collect(x, key));
      else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) collect(x, k);
    };
    collect(cards);
    for (const at of ['/api/epics', '/api/milestones', '/api/repos', ...[...cards.map((c) => c.id), id('epic')].map((x) => `/api/beads/${x}`)]) collect(await get(at).catch(() => ({})));
    // Words of ours that somebody also gave as a name stay ours.
    for (const w of ['Board', 'Epics', 'Milestones', 'none', 'task', 'epic']) own.delete(w);
    const theirs = [...own].filter((x) => x.length > 2).sort((a, b) => b.length - a.length);

    const wrong = new Set<string>();
    let count = 0;
    const places: string[] = [];
    const reads = async (where: string) => {
      await page.waitForTimeout(150);
      const said = await texts(page, theirs);
      if (said.length < 5) fail(`${where}: only ${said.length} texts on screen`);
      count += said.length;
      places.push(where);
      for (const t of said) for (const p of problems(t)) wrong.add(`${where}: "${t.text.slice(0, 100)}" ${p}`);
      const dir = process.env.STRAND_E2E_SHOTS;
      if (!dir) return;
      mkdirSync(dir, { recursive: true });
      for (const theme of ['light', 'dark'] as const) {
        await page.evaluate((dark) => void document.documentElement.classList.toggle('dark', dark), theme === 'dark');
        await page.waitForTimeout(200);
        await page.screenshot({ path: path.join(dir, `${where.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${theme}.png`) });
      }
      await page.evaluate(() => void document.documentElement.classList.remove('dark'));
    };
    const go = async (h: string, view: string) => {
      await page.evaluate((x) => void (location.hash = x), h);
      await page.locator(`main section[aria-label="${view}"]:not([aria-busy="true"])`).waitFor({ timeout: 20_000 });
    };
    const drawer = page.locator('section.detail:not(.empty)');
    const dialog = page.locator('[role="dialog"], [role="alertdialog"]').last();
    const shut = async () => {
      await page.keyboard.press('Escape');
      await dialog.waitFor({ state: 'detached', timeout: 10_000 });
    };

    await page.locator('main section[aria-label]').first().waitFor({ timeout: 20_000 });
    await reads('First-run setup');
    await page.getByRole('button', { name: 'Skip for now' }).click();

    await go('#/board', 'Board');
    await page.locator('.board [data-bead-id]').first().waitFor();
    await reads('Board');
    for (const by of ['Epic', 'Milestone']) {
      const group = page.locator('main').getByRole('radio', { name: by, exact: true });
      if (await group.count()) {
        await group.click();
        await reads(`Board by ${by.toLowerCase()}`);
      }
    }

    for (const name of ['specify', 'build', 'verify', 'review', 'blocked', 'chore', 'epic']) {
      await go(`#/board/${id(name)}`, 'Board').catch(() => undefined);
      await drawer.locator('.panelbar').waitFor({ timeout: 20_000 });
      await drawer.getByRole('tab').nth(2).waitFor({ timeout: 20_000 });
      const tabs = await drawer.getByRole('tab').allTextContents();
      for (let i = 0; i < tabs.length; i++) {
        await drawer.getByRole('tab').nth(i).click();
        await reads(`Bead ${name}, ${tabs[i]!.trim()}`);
      }
    }

    // The menus and dialogs of a bead.
    await go(`#/board/${id('specify')}`, 'Board');
    await drawer.getByRole('tab', { name: /^Story/ }).click();
    await drawer.getByRole('button', { name: 'Edit', exact: true }).click();
    await dialog.waitFor();
    for (const t of await dialog.getByRole('tab').all()) {
      await t.click();
      await reads(`Edit, ${(await t.textContent())!.trim()}`);
    }
    await shut();
    await drawer.getByRole('button', { name: 'Actions', exact: true }).click();
    await reads('Actions of a bead');
    await page.keyboard.press('Escape');

    await go('#/epics', 'Epics');
    await reads('Epics');
    await go(`#/epics/${id('epic')}`, 'Epics');
    await page.getByRole('button', { name: 'Add beads', exact: true }).first().waitFor();
    await reads('An epic');
    await page.getByRole('radio', { name: 'Tree', exact: true }).click();
    await page.locator('.react-flow [data-bead-id]').first().waitFor({ timeout: 20_000 });
    await reads('An epic as a tree');
    await page.getByRole('radio', { name: 'List', exact: true }).click();
    await page.getByRole('button', { name: 'Add beads', exact: true }).first().click();
    await dialog.waitFor();
    // With nothing ticked there is no count to say.
    if ((await dialog.getByRole('button', { name: /^Add \d+ bead/ }).count()) !== 0) fail('Add beads counts none');
    await dialog.getByRole('button', { name: 'Add beads', exact: true }).waitFor();
    await reads('Add beads');
    await shut();
    await page.getByRole('button', { name: 'New epic', exact: true }).first().click();
    await dialog.waitFor();
    await reads('New epic');
    await shut();

    await go('#/milestones', 'Milestones');
    await reads('Milestones');
    await page.getByRole('button', { name: 'New milestone', exact: true }).first().click();
    await dialog.waitFor();
    await reads('New milestone');
    await shut();

    await page.keyboard.press('Control+n');
    await dialog.waitFor();
    await reads('New bead');
    // Its complaints too.
    await dialog.getByRole('button', { name: 'Create', exact: true }).click();
    await reads('New bead, not complete');
    await shut();

    for (const x of SETTINGS_SECTIONS) {
      await page.evaluate((h) => void (location.hash = h), `#/settings/${x.id}`);
      await page.locator('main').getByRole('heading', { name: x.title }).first().waitFor({ timeout: 20_000 });
      await until(`the settings of ${x.title}`, 10_000, async () => ((await page.locator('main [data-slot="skeleton"], main [aria-busy="true"]').count()) === 0 ? true : undefined));
      await reads(`Settings, ${x.title}`);
    }

    // The menu bar, each menu with what opens from it, and the menu of the sessions.
    await go('#/board', 'Board');
    const menus = page.getByRole('menubar').getByRole('menuitem');
    for (let i = 0; i < (await menus.count()); i++) {
      const name = (await menus.nth(i).textContent())!.trim();
      await menus.nth(i).click();
      await page.getByRole('menu').first().waitFor();
      await reads(`Menu ${name}`);
      await page.keyboard.press('Escape');
      await page.getByRole('menu').first().waitFor({ state: 'detached' });
    }
    await page.getByRole('button', { name: /^Sessions/ }).first().click();
    await reads('Sessions');
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: /^Workspace chat/ }).first().click();
    await reads('Workspace chat');

    if (wrong.size) fail(`${wrong.size} texts are not as design/wording.md says:\n  ${[...wrong].join('\n  ')}`);
    console.log(`AT-3: ${count} texts in ${places.length} places hold no stored value, no lower-case name and no word with another name here`);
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
  console.log('PASS: the texts of the app');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
