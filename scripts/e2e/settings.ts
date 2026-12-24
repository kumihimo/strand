/**
 * End-to-end check (Linux): Settings in sections, and what is saved when.
 *
 *   npm run test:settings            (builds the UI first)
 *   node scripts/e2e/settings.ts     (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded and a stand-in for claude. The section
 * is in the address, through a reload, Back and Forward and with a bead open; each choice has a plain name and is saved
 * as it is made; text is saved with Save, and leaving it asks; a refused save goes back, with the error at its field; a
 * variable and a restart are named; the theme is the one of the View menu; an install goes on while another section
 * shows; the keyboard and 640 px work. Set STRAND_E2E_SHOTS to a folder to keep screenshots of every section. Needs a
 * display, bd on PATH and git. The sandbox is removed on a pass and kept on a failure.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { SetupView } from '../../src/cockpit/setup-routes.ts';
import { CHOICE_NAMES, CONTROLS, SETTINGS_SECTIONS, type SettingControl } from '../../ui/src/lib/settings.ts';
import type { Locator } from 'playwright-core';
import { ROOT, expectWindowFit, fail, launchApp, quitApp, run, sandbox, stopHost, until, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };
/** What each kind of control is on the page. */
const DRAWN: Record<SettingControl, string> = { switch: '[role="switch"]', toggle: '[role="radio"][data-slot="toggle-group-item"]', dropdown: '[role="combobox"]', model: '[role="combobox"]', cards: '[role="radio"][data-slot="radio-group-item"]', text: 'input[type="text"]' };
const LEAVE = 'Leave without saving?';

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:settings does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox({ STRAND_CLAUDE_EFFORT: 'xhigh' });
  let passed = false;
  let launched: Launched | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const bead = /\bbuild=(\S+)/.exec(seeded)?.[1] ?? fail(`no build bead in the seed output:\n${seeded}`);
    const file = path.join(s.configDir, 'config.json');
    const config = () => (existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> & { wip?: Record<string, unknown> }) : {});
    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await page.setViewportSize(WIDE);
    const broke: string[] = [];
    page.on('pageerror', (e) => void broke.push(e.message));
    page.on('dialog', (d) => void d.dismiss().catch(() => undefined));

    const main = page.locator('main section[aria-label="Settings"]');
    const nav = main.getByRole('navigation', { name: 'Sections of Settings' });
    const link = (title: string) => nav.getByRole('link', { name: title, exact: true });
    const setting = (key: string) => main.locator(`[data-setting="${key}"]`);
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const question = page.getByRole('alertdialog');
    const hash = () => page.evaluate(() => location.hash);
    const go = (h: string) => page.evaluate((x) => void (location.hash = x), h);
    const same = (what: string, got: unknown, want: unknown) => JSON.stringify(got) === JSON.stringify(want) || fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    /** One section is on the page: this one, marked in the list. */
    const shows = async (what: string, title: string) => {
      await main.locator(`section[aria-label="${title}"]`).waitFor({ timeout: 20_000 }).catch(async () => fail(`${what}: ${title} is not shown, at ${await hash()}`));
      same(what, await main.locator('section').evaluateAll((els) => els.map((e) => e.getAttribute('aria-label'))), [title]);
      same(`${what}: the list`, await nav.locator('a[aria-current="page"]').allTextContents(), [title]);
    };
    const wants = (what: string, probe: () => boolean | Promise<boolean>) => until(what, 10_000, async () => ((await probe()) ? true : undefined));
    const options = async (list: Locator) => {
      await list.click();
      const out = await page.getByRole('option').allInnerTexts();
      await page.keyboard.press('Escape');
      await page.getByRole('listbox').waitFor({ state: 'detached' });
      return out.map((x) => x.trim());
    };
    const pick = async (list: Locator, name: string) => {
      await list.click();
      await page.getByRole('option', { name, exact: true }).click();
      await page.getByRole('listbox').waitFor({ state: 'detached' });
    };
    const saved = (key: string) => setting(key).getByText('Saved.', { exact: true }).waitFor({ timeout: 10_000 });
    const line = async (key: string, text: string) => void (await setting(key).getByText(text, { exact: true }).waitFor({ timeout: 10_000 }).catch(async () => fail(`${key} does not say "${text}": ${await setting(key).innerText()}`)));

    // AT-1, AT-7: a first run lands on Tools. The stand-in claude is an old version.
    await shows('a first run', 'Tools');
    same('the address of a first run', await hash(), '#/settings/tools');
    await go('#/settings');
    await shows('#/settings', 'Appearance');
    for (const { id, title } of SETTINGS_SECTIONS) {
      await link(title).click();
      await shows(`a press on ${title}`, title);
      same('its address', await hash(), `#/settings/${id}`);
    }
    await page.reload();
    await shows('a reload', 'Tools');
    await page.evaluate(() => history.back());
    await shows('Back', 'Notifications');
    await page.evaluate(() => history.back());
    await shows('Back again', 'Work in progress');
    await page.evaluate(() => history.forward());
    await shows('Forward', 'Notifications');
    await go('#/settings/nothing');
    await shows('a section there is not', 'Appearance');
    await go(`#/settings/git?bead=${bead}`);
    await page.locator(`section.detail[aria-label^="Bead ${bead}:"] .panelbar`).waitFor({ timeout: 20_000 });
    await link('Workspace').click();
    await shows('with a bead open', 'Workspace');
    same('the address with a bead', await hash(), `#/settings/workspace?bead=${bead}`);
    await button('Close the bead').click();
    await wants('the bead to close', async () => (await hash()) === '#/settings/workspace');
    console.log('AT-1: the section is in the address, through a press, a reload, Back, Forward and an open bead');

    // AT-3: names, not stored values.
    const values = new Set(Object.values(CHOICE_NAMES).flatMap((names) => Object.keys(names)));
    let names = 0;
    for (const { id, title } of SETTINGS_SECTIONS) {
      await go(`#/settings/${id}`);
      await shows(id, title);
      const said = await main.locator('section').locator('[data-slot="toggle-group-item"]').allTextContents();
      for (const list of await main.locator('section [role="combobox"]:enabled').all()) said.push(...(await options(list)));
      // The control of each setting is the one the table names.
      for (const key of SETTINGS_SECTIONS.find((x) => x.id === id)!.keys) {
        const drawn: string[] = [];
        for (const sel of new Set(Object.values(DRAWN))) if (await setting(key).locator(sel).count()) drawn.push(sel);
        same(`the control of ${key}`, drawn, [DRAWN[CONTROLS[key]!]]);
      }
      names += said.length;
      const raw = said.filter((x) => values.has(x.replace(' (default)', '')));
      if (raw.length) fail(`${title} shows ${raw.join(', ')}`);
      await expectWindowFit(page, title);
    }
    if (names < 18) fail(`only ${names} choices were seen`);
    console.log(`AT-3: ${names} choices, each with a plain name`);

    // AT-5: a variable, a restart, and an error at its field.
    await go('#/settings/claude-code');
    await line('claudeEffort', 'Set by STRAND_CLAUDE_EFFORT.');
    const effort = setting('claudeEffort').getByLabel('Effort');
    if (!(await effort.isDisabled()) || (await effort.innerText()) !== 'Extra high') fail('the effort of the variable can be changed, or is not shown');
    await go('#/settings/workspace');
    await line('workspaceRoot', 'Set by STRAND_WORKSPACE.');
    const root = setting('workspaceRoot').getByLabel('Workspace folder');
    if ((await root.inputValue()) !== s.ws || (await root.isEditable())) fail('the workspace of the variable can be changed, or is not shown');
    await line('docsRepo', 'Empty uses the default folder. Needs a restart.');
    const docs = setting('docsRepo').getByLabel('Docs folder');
    const before = JSON.stringify(config());
    await docs.fill('docs');
    await docs.press('Enter');
    await setting('docsRepo').getByRole('alert').getByText('Give the full path, from the root or the drive.').waitFor({ timeout: 10_000 });
    if ((await docs.inputValue()) !== 'docs' || (await docs.getAttribute('aria-invalid')) !== 'true') fail('a refused text is gone or not marked');
    if (JSON.stringify(config()) !== before) fail('a refused path is saved');
    // The folders have one Save: with two of them, sessions would read a tracker nobody chose.
    const tracker = setting('trackerDir').getByLabel('Tracker folder');
    await tracker.fill(path.join(s.ws, 'other tracker'));
    await docs.fill(path.join(s.ws, 'elsewhere'));
    if (await setting('docsRepo').getByRole('alert').count()) fail('the error stays on a new text');
    same('the Saves of the folders', await main.getByRole('button', { name: 'Save', exact: true }).count(), 1);
    await main.getByRole('button', { name: 'Save', exact: true }).click();
    await saved('docsRepo');
    await saved('trackerDir');
    await line('docsRepo', 'Sessions use it already. Quit and reopen Strand now.');
    same('the saved folders', [config().trackerDir, config().docsRepo], [path.join(s.ws, 'other tracker'), path.join(s.ws, 'elsewhere')]);
    if (!(await tracker.evaluate((e) => e === document.activeElement))) fail('after Save the focus is not in a field');
    await docs.fill('');
    await tracker.fill('');
    await tracker.press('Enter');
    await line('docsRepo', 'Empty uses the default folder. Needs a restart.');
    same('the folders set back', ['docsRepo' in config(), 'trackerDir' in config()], [false, false]);
    await main.getByText(`Settings are saved in ${file}.`).waitFor();
    console.log('AT-5: a variable, a restart and an error are each said in one line at the setting');

    // AT-6: a choice is saved as it is made, and the last of two quick ones counts.
    await go('#/settings/work-in-progress');
    const mode = (name: string) => setting('wip.mode').getByRole('radio', { name, exact: true });
    const isOn = async (name: string) => (await mode(name).getAttribute('aria-checked')) === 'true';
    await mode('Refuse').click();
    await saved('wip.mode');
    same('the saved mode', config().wip?.mode, 'refuse');
    await mode('Warn (default)').click();
    await wants('the default to leave the file', () => config().wip?.mode === undefined);
    let slow = 0;
    await page.route('**/api/settings', async (r) => {
      if (r.request().method() === 'PUT' && slow-- > 0) await new Promise((done) => setTimeout(done, 700));
      await r.continue();
    });
    slow = 3;
    await mode('Refuse').click();
    await mode('Warn (default)').click();
    await mode('Refuse').click();
    if (!(await isOn('Refuse'))) fail('the last press does not show while an older one is saved');
    // Three saves of 700 ms: none of the older ones moves the control when it ends.
    for (let i = 0; i < 30; i++) {
      if (!(await isOn('Refuse'))) fail('an older save moved the control back');
      await page.waitForTimeout(100);
    }
    if (config().wip?.mode !== 'refuse' || !(await isOn('Refuse'))) fail(`quick presses ended on ${JSON.stringify(config().wip)}`);
    await page.unroute('**/api/settings');
    // Refused: the control goes back and says why, there.
    await page.route('**/api/settings', (r) => (r.request().method() === 'PUT' ? r.fulfill({ status: 409, json: { error: 'Cannot read config file: denied' } }) : r.continue()));
    await mode('Warn (default)').click();
    await setting('wip.mode').getByRole('alert').getByText('Cannot read config file: denied.').waitFor({ timeout: 10_000 });
    if (!(await isOn('Refuse'))) fail('after a refused save the control does not go back');
    await page.unroute('**/api/settings');

    // Text waits for Save, and nothing else saves it. The file changes meanwhile: what is typed stays, the rest follows.
    const build = setting('wip.build').getByLabel('Limit for Build');
    await build.fill('7');
    await page.waitForTimeout(400);
    if (config().wip?.build === 7) fail('typed text is saved before Save');
    writeFileSync(file, JSON.stringify({ ...config(), wip: { build: 4, review: 6, mode: 'warn' } }));
    await page.evaluate(() => void dispatchEvent(new Event('focus')));
    await wants('the change of the file to show', async () => (await setting('wip.review').getByLabel('Limit for Review').inputValue()) === '6' && (await isOn('Warn (default)')));
    same('the typed limit', await build.inputValue(), '7');
    // Leaving asks: by the list, by Back, by another page, and by a reload.
    await app.evaluate(({ dialog }) => {
      const g = globalThis as unknown as { asked: string[] };
      g.asked = [];
      dialog.showMessageBoxSync = ((_w: unknown, o: { message: string }) => (g.asked.push(o.message), 1)) as unknown as typeof dialog.showMessageBoxSync;
    });
    for (const [how, leave] of [
      ['the list', () => link('Tools').click()],
      ['Back', () => page.evaluate(() => history.back())],
      ['another page', () => page.keyboard.press('Control+1')],
    ] as const) {
      await leave();
      await question.getByText(LEAVE).waitFor({ timeout: 5_000 }).catch(() => fail(`${how} does not ask`));
      await button('Keep editing').click();
      await question.waitFor({ state: 'detached' });
      if ((await build.inputValue()) !== '7' || (await hash()) !== '#/settings/work-in-progress') fail(`${how}: the text or the section is lost`);
    }
    await page.evaluate(() => void setTimeout(() => location.reload(), 0));
    await until('the question of a reload', 5_000, async () => ((await app.evaluate(() => (globalThis as unknown as { asked: string[] }).asked.length)) ? true : undefined));
    same('the text after a reload that was refused', await build.inputValue(), '7');
    await link('Tools').click();
    await button('Leave').click();
    await shows('after Leave', 'Tools');
    await link('Work in progress').click();
    same('the limit after Leave', await build.inputValue(), '4');
    await build.fill('many');
    await setting('wip.build').getByRole('button', { name: 'Discard', exact: true }).click();
    same('the limit after Discard', await build.inputValue(), '4');
    await link('Tools').click();
    await shows('with nothing typed', 'Tools');

    // A model with no name of ours: typed once, and then one of the list.
    await link('Claude Code').click();
    const model = setting('claudeModel').getByLabel('Model', { exact: true });
    await model.waitFor();
    const MODELS = ['Opus (default)', 'Sonnet', 'Haiku', 'Fable', 'Set by Claude Code'];
    same('the models', await options(model), [...MODELS, 'Other…']);
    // Keys on a closed list save nothing: they open it. Enter picks.
    const permission = setting('claudePermissionMode').getByLabel('Permission mode');
    const puts: string[] = [];
    page.on('request', (q) => void (q.method() === 'PUT' && puts.push(q.postData() ?? '')));
    for (const key of ['ArrowDown', 'ArrowUp', 'b']) {
      await permission.focus();
      await page.keyboard.press(key);
      await page.getByRole('listbox').waitFor({ timeout: 5_000 }).catch(() => fail(`${key} does not open the list`));
      await page.keyboard.press('ArrowDown', { delay: 60 });
      await page.keyboard.press('Escape');
      await page.getByRole('listbox').waitFor({ state: 'detached' });
    }
    await page.waitForTimeout(300);
    same('what keys on a closed list save', puts, []);
    await page.keyboard.press('ArrowDown');
    await page.getByRole('listbox').waitFor();
    await page.keyboard.press('ArrowDown', { delay: 60 });
    await page.keyboard.press('Enter');
    await saved('claudePermissionMode');
    same('the picked permission mode', [puts, config().claudePermissionMode], [['{"claudePermissionMode":"acceptEdits"}'], 'acceptEdits']);
    if (!(await permission.evaluate((e) => e === document.activeElement))) fail('after a pick the focus is not on the list');
    await pick(permission, 'Set by Claude Code (default)');

    await pick(model, 'Sonnet');
    await saved('claudeModel');
    same('the saved model', config().claudeModel, 'sonnet');
    await pick(model, 'Other…');
    const modelId = setting('claudeModel').getByLabel('Model id');
    await modelId.fill('two words');
    await modelId.press('Enter');
    await setting('claudeModel').getByRole('alert').getByText('Give a model alias or id, or default.').waitFor({ timeout: 10_000 });
    // What is typed while the first is saved stays.
    await page.route('**/api/settings', async (r) => {
      if (r.request().method() === 'PUT') await new Promise((done) => setTimeout(done, 900));
      await r.continue();
    });
    await modelId.fill(' claude-demo-1 ');
    await modelId.press('Enter');
    await modelId.fill('claude-demo-2');
    await wants('the first id to be saved', () => config().claudeModel === 'claude-demo-1');
    await page.waitForTimeout(400);
    same('what was typed meanwhile', await modelId.inputValue(), 'claude-demo-2');
    // Another model is picked: the typed id stays until it is saved or discarded.
    await pick(model, 'Haiku');
    await setting('claudeModel').getByRole('status').getByText('Saving…', { exact: true }).first().waitFor({ timeout: 3_000 }).catch(() => fail('a slow save is not said'));
    await wants('Haiku', () => config().claudeModel === 'haiku');
    await page.unroute('**/api/settings');
    same('the typed id after another pick', [await modelId.inputValue(), await model.innerText()], ['claude-demo-2', 'Haiku']);
    await modelId.press('Enter');
    await modelId.waitFor({ state: 'detached' });
    same('the second id', config().claudeModel, 'claude-demo-2');
    if (!(await model.evaluate((e) => e === document.activeElement))) fail('after a model id is saved the focus is not on the list');
    await pick(model, 'Opus (default)');
    await wants('the default model', () => !('claudeModel' in config()));
    same('the ids that were in use', await options(model), [...MODELS, 'claude-demo-1', 'claude-demo-2', 'Other…']);
    await pick(model, 'claude-demo-1');
    await wants('the first id again', () => config().claudeModel === 'claude-demo-1');
    await saved('claudeModel');
    await page.reload();
    await wants('the model of the file to show', async () => (await model.innerText()) === 'claude-demo-1');
    await pick(model, 'Opus (default)');
    await wants('the default model', () => !('claudeModel' in config()));

    // A choice that is still being saved: a reload asks, also from another page.
    const dialogs = () => app.evaluate(() => (globalThis as unknown as { asked: string[] }).asked.length);
    let letGo!: () => void;
    const held = new Promise<void>((done) => (letGo = done));
    await page.route('**/api/settings', async (r) => {
      if (r.request().method() === 'PUT') await held;
      await r.continue();
    });
    await link('Notifications').click();
    await setting('tray').getByRole('switch').click();
    await page.keyboard.press('Control+1');
    await wants('the Board', async () => (await hash()).startsWith('#/board'));
    const askedBefore = await dialogs();
    await page.evaluate(() => void setTimeout(() => location.reload(), 0));
    await until('the question while a choice is saved', 5_000, async () => ((await dialogs()) > askedBefore ? true : undefined));
    letGo();
    await wants('the choice to be saved', () => config().tray === 'off');
    // The file has it a moment before the page knows.
    await page.waitForTimeout(500);
    await page.unroute('**/api/settings');
    await page.reload();
    same('the questions once it is saved', await dialogs(), askedBefore + 1);
    await go('#/settings/notifications');
    await setting('tray').getByRole('switch').click();
    await wants('the tray to be on again', () => config().tray === 'on');

    // "Saved." of the branches goes with the section.
    await link('Git and pull requests').click();
    await setting('branches').getByRole('radio', { name: 'Git worktrees' }).click();
    await saved('branches');
    await setting('branches').getByRole('radio', { name: 'GitButler' }).click();
    await wants('GitButler to be saved', () => config().branches === 'gitbutler');
    await saved('branches');
    await link('Workspace').click();
    await link('Git and pull requests').click();
    await shows('Git again', 'Git and pull requests');
    await setting('branches').waitFor();
    same('"Saved." after coming back', await setting('branches').getByText('Saved.').count(), 0);
    await link('Tools').click();
    for (const name of ['Git worktrees', 'GitButler']) {
      await setting('branches').getByRole('radio', { name }).click();
      await wants(`${name} to be saved in Tools`, () => config().branches === (name === 'GitButler' ? 'gitbutler' : 'worktree'));
      await saved('branches');
    }
    await link('Git and pull requests').click();
    await shows('Git after Tools', 'Git and pull requests');
    await setting('branches').waitFor();
    same('"Saved." of Tools in Git', await setting('branches').getByText('Saved.').count(), 0);
    await page.route('**/api/settings', (r) => (r.request().method() === 'PUT' ? r.fulfill({ status: 400, json: { error: 'no', fields: { branches: 'cannot be that' } } }) : r.continue()));
    await setting('branches').getByRole('radio', { name: 'Git worktrees' }).click();
    const why = setting('branches').getByRole('alert').getByText('Cannot be that.');
    await why.waitFor({ timeout: 10_000 });
    if (!(await setting('branches').getByRole('radiogroup').getAttribute('aria-describedby'))?.split(' ').includes((await why.getAttribute('id')) ?? '?')) fail('the error is not in the description of the group');
    await page.unroute('**/api/settings');

    // The path of a tool: the list above says what it is now, and back.
    await link('Tools').click();
    const other = path.join(s.box, 'other gh');
    mkdirSync(other);
    writeFileSync(path.join(other, 'gh'), "#!/bin/sh\necho 'gh version 9.8.7'\n", { mode: 0o755 });
    const gh = setting('ghPath').getByLabel('GitHub CLI path');
    await gh.fill(path.join(other, 'gh'));
    await gh.press('Enter');
    await main.getByText('Installed: 9.8.7').waitFor({ timeout: 10_000 }).catch(() => fail('the list has not the program of the saved path'));
    await gh.fill('');
    await gh.press('Enter');
    await wants('the list without the path', async () => (await main.getByText('Installed: 9.8.7').count()) === 0);

    // A value Strand cannot use, and a file it cannot read. Both are said, and the first is corrected here.
    const good = readFileSync(file, 'utf8');
    await link('Work in progress').click();
    writeFileSync(file, JSON.stringify({ ...config(), wip: { mode: 'shout' } }));
    await page.evaluate(() => void dispatchEvent(new Event('focus')));
    await setting('wip.mode').getByRole('alert').getByText('The config file has "shout". Use one of warn, refuse.').waitFor({ timeout: 10_000 });
    await build.fill('5');
    await build.press('Enter');
    await setting('wip.build').getByRole('alert').getByText(/^When a limit is reached is "shout" in the config file/).waitFor({ timeout: 10_000 });
    same('the file after a refusal', config().wip, { mode: 'shout' });
    await mode('Refuse').click();
    await wants('the corrected value', () => config().wip?.mode === 'refuse');
    await build.press('Enter');
    await saved('wip.build');
    writeFileSync(file, '{ broken');
    await page.evaluate(() => void dispatchEvent(new Event('focus')));
    await main.getByRole('alert').getByText(/is not valid JSON\. Correct it/).waitFor({ timeout: 10_000 });
    same('what was shown stays', await build.inputValue(), '5');
    writeFileSync(file, good);
    await page.evaluate(() => void dispatchEvent(new Event('focus')));
    await main.getByRole('alert').waitFor({ state: 'detached', timeout: 10_000 });
    console.log('AT-6: choices save as they are made, text with Save; a refused save goes back; leaving typed text asks');

    // AT-7: one theme, from both places.
    await link('Appearance').click();
    const theme = (name: string) => main.getByRole('radio', { name, exact: true });
    const classes = () => page.evaluate(() => document.documentElement.className.trim());
    const menuTheme = async (pick?: string) => {
      await page.getByRole('menuitem', { name: 'View', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Theme' }).click();
      const on = await page.getByRole('menuitemradio', { checked: true }).innerText();
      if (pick) await page.getByRole('menuitemradio', { name: pick }).click();
      else await page.keyboard.press('Escape');
      while (await page.getByRole('menu').count()) await page.keyboard.press('Escape'), await page.waitForTimeout(100);
      return on.trim();
    };
    await theme('Dark').click();
    await wants('the dark theme', async () => (await classes()) === 'dark');
    same('the theme in the menu', await menuTheme('High contrast'), 'Dark');
    await wants('the theme of the menu in Settings', async () => (await theme('High contrast').getAttribute('aria-checked')) === 'true' && (await classes()) === 'dark contrast');
    await theme('Light').click();
    // An install goes on while another section shows. It is a stand-in: nothing is downloaded.
    let done = false;
    let asked = 0;
    const state = () => ({ tool: 'gh', state: done ? 'done' : 'running', log: ['Downloading'] });
    await page.route('**/api/setup', async (r) => {
      const view = (await (await r.fetch()).json()) as SetupView;
      await r.fulfill({ json: { ...view, tools: view.tools.map((t) => (t.name === 'gh' ? (done ? { ...t, status: 'ok', found: '9.9.9' } : { name: t.name, min: t.min, required: t.required, status: 'missing' }) : t)) } });
    });
    await page.route('**/api/setup/install', (r) => r.fulfill({ status: 202, json: { install: state() } }));
    await page.route('**/api/setup/install/gh', (r) => (asked++, r.fulfill({ json: state() })));
    await link('Tools').click();
    await button('Check again').click();
    await main.getByRole('checkbox', { name: /I accept the licence of GitHub CLI/ }).click();
    await main.getByRole('button', { name: /^Install GitHub CLI/ }).click();
    await main.getByText(/^Installing GitHub CLI/).waitFor();
    await link('Notifications').click();
    const had = asked;
    await wants('the install to be followed from another section', () => asked > had + 1);
    done = true;
    await link('Tools').click();
    await main.getByText('Installed: 9.9.9').waitFor({ timeout: 10_000 });
    await page.unrouteAll({ behavior: 'wait' });
    console.log('AT-7: the theme is the one of the View menu, both ways, and an install goes on while another section shows');

    // AT-8: the keyboard. The list is links, a toggle group is one stop with arrows, and focus is never lost.
    const focus = () => page.evaluate(() => (document.activeElement === document.body ? 'nothing' : ((document.activeElement as HTMLElement).innerText || document.activeElement!.getAttribute('aria-labelledby')) ?? ''));
    await link('Claude Code').focus();
    for (let i = 0; i < 2; i++) await page.keyboard.press('Tab');
    same('two Tabs on', await focus(), 'Work in progress');
    await page.keyboard.press('Enter');
    await shows('Enter on a link', 'Work in progress');
    same('the focus after a new section', await focus(), 'Work in progress');
    await mode('Warn (default)').focus();
    await page.keyboard.press('ArrowRight', { delay: 60 });
    same('an arrow in the toggle group', await focus(), 'Refuse');
    await page.keyboard.press('Space');
    await saved('wip.mode');
    same('the focus after a save', await focus(), 'Refuse');
    await page.evaluate(() => (document.activeElement as HTMLElement).focus());
    await page.evaluate(() => history.back());
    await shows('Back from a control', 'Tools');
    if ((await focus()) === 'nothing') fail('the focus is lost with the section');
    await link('Notifications').click();
    const tray = setting('tray').getByRole('switch', { name: 'Stay in the tray when the window closes' });
    await tray.focus();
    await page.keyboard.press('Space');
    await saved('tray');
    same('the switch', config().tray, 'off');

    // 640 px: the list is above the section, nothing is cut, and a contrast theme of Windows marks what is chosen.
    const shots = process.env.STRAND_E2E_SHOTS;
    if (shots) mkdirSync(shots, { recursive: true });
    for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
      await page.setViewportSize(viewport);
      for (const { id, title } of SETTINGS_SECTIONS) {
        await link(title).click();
        await shows(`${title} ${size}`, title);
        await page.mouse.move(viewport.width / 2, 20);
        await page.waitForTimeout(250);
        await expectWindowFit(page, `${title} ${size}`);
        const cut = await main.evaluate((el) => {
          const right = el.getBoundingClientRect().right + 1;
          return [...el.querySelectorAll<HTMLElement>('a, button, input, select, p, h3')].filter((e) => e.getBoundingClientRect().right > right).map((e) => e.innerText || e.outerHTML.slice(0, 80));
        });
        if (cut.length) fail(`${title} ${size}: cut at the right: ${cut.join('; ')}`);
        const [list, body] = [await nav.boundingBox(), await main.locator('section').boundingBox()];
        if (size === 'wide' ? list!.x + list!.width > body!.x : list!.y + list!.height > body!.y) fail(`${title} ${size}: the list is not ${size === 'wide' ? 'beside' : 'above'} the section`);
        if (!shots) continue;
        for (const t of ['light', 'dark', ...(size === 'wide' ? ['dark contrast'] : [])]) {
          await page.evaluate((c) => void (document.documentElement.className = c), t);
          await page.waitForTimeout(200);
          await page.screenshot({ path: path.join(shots, `${id}-${size}-${t.split(' ').at(-1)}.png`) });
        }
        await page.evaluate(() => void (document.documentElement.className = 'light'));
      }
    }
    await page.emulateMedia({ forcedColors: 'active' });
    await link('Work in progress').click();
    await shows('a contrast theme', 'Work in progress');
    await page.waitForTimeout(400);
    const edge = (sel: string) => main.locator(sel).first().evaluate((e) => getComputedStyle(e).borderTopWidth);
    same('the edge of the section and the choice in a contrast theme', [await edge('nav a[aria-current="page"]'), await edge('[role="radio"][aria-checked="true"]')], ['3px', '3px']);
    if (shots) await page.screenshot({ path: path.join(shots, 'work-in-progress-narrow-forced.png') });
    if (shots) {
      const open = setting('claudePermissionMode').getByLabel('Permission mode');
      for (const [name, theme] of [['forced', 'light'], ['light', 'light'], ['dark', 'dark']] as const) {
        await page.emulateMedia({ forcedColors: name === 'forced' ? 'active' : null });
        await page.evaluate((c) => void (document.documentElement.className = c), theme);
        await link('Claude Code').click();
        await open.click();
        await page.waitForTimeout(300);
        await page.screenshot({ path: path.join(shots, `claude-code-open-${name}.png`) });
        await page.keyboard.press('Escape');
        await link('Workspace').click();
        await setting('trackerDir').getByLabel('Tracker folder').fill('/x');
        await page.screenshot({ path: path.join(shots, `workspace-typed-${name}.png`) });
        await main.getByRole('button', { name: 'Discard', exact: true }).click();
      }
      await page.evaluate(() => void (document.documentElement.className = 'light'));
    }
    await page.emulateMedia({ forcedColors: null });
    console.log('AT-8: links, switches and toggles work from the keyboard, and every section fits at 1280 and 640 px');

    same('errors on the page', broke, []);
    passed = true;
    console.log('PASS');
  } finally {
    if (!passed && launched) await launched.page.screenshot({ path: path.join(s.box, 'failure.png') }).catch(() => undefined);
    if (launched) await quitApp(launched.app).catch((e: Error) => console.error(e.message));
    await stopHost(s).catch((e: Error) => console.error(e.message));
    if (passed) rmSync(s.box, { recursive: true, force: true });
    else console.error(`sandbox kept: ${s.box}`);
  }
}

await main();
