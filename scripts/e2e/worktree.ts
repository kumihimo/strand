/**
 * End-to-end check (Linux): someone new, from the first run to an open pull request, with git worktrees and no `but` on
 * PATH (ADR 0043, ADR 0056), and the choice between git worktrees and GitButler.
 *
 *   npm run test:worktree           (builds the UI first)
 *   node scripts/e2e/worktree.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with no config, no tracker and no workspace, a stand-in for claude and
 * a local HTTP server for the forge. No GitButler is ever downloaded: its install is a stand-in too. Set STRAND_E2E_SHOTS
 * to a folder to keep screenshots, light, dark and in a contrast theme, wide and narrow. Needs a display, bd on PATH and
 * git. The sandbox is removed on a pass and kept on a failure.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import type { SetupView } from '../../src/cockpit/setup-routes.ts';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostDir, hostFile } from '../../src/host/paths.ts';
import { ROOT, api, expectWindowFit, fail, launchApp, quitApp, run, sandbox, stopHost, until, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };

/** A screenshot in light, dark and a Windows contrast theme, at 1280x800 and at a narrow width, with `at` in view. */
async function shots(page: Page, name: string, at: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark', 'contrast'] as const) {
      await page.evaluate((dark) => void document.documentElement.classList.toggle('dark', dark), theme === 'dark');
      await page.emulateMedia({ forcedColors: theme === 'contrast' ? 'active' : null });
      await page.locator(at).last().scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(dir, `${name}-${size}-${theme}.png`) });
    }
  }
  await page.emulateMedia({ forcedColors: null });
  await page.evaluate(() => void document.documentElement.classList.remove('dark'));
  await page.setViewportSize(WIDE);
}

/** A PATH with everything the app and the demo need, and no `but`. */
function pathWithoutBut(box: string): string {
  const bin = path.join(box, 'bin');
  mkdirSync(bin);
  const dirs = (process.env.PATH ?? '').split(':');
  for (const tool of ['bd', 'node']) {
    symlinkSync(dirs.map((d) => path.join(d, tool)).find((p) => existsSync(p)) ?? fail(`${tool} is not on PATH`), path.join(bin, tool));
  }
  return [bin, ...dirs.filter((d) => d && !existsSync(path.join(d, 'but')))].join(':');
}

/** A forge that takes one pull request for acme/app. */
async function forge(): Promise<{ url: string; server: Server; opened: { head: string; title: string }[] }> {
  const opened: { head: string; title: string }[] = [];
  let url = '';
  const pull = () => ({ number: 9, state: 'open', merged: false, html_url: `${url}/acme/app/pulls/9`, head: { ref: opened[0]?.head, sha: 'abc', repo: { full_name: 'acme/app' } } });
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      const at = new URL(req.url!, url).pathname;
      if (req.method === 'POST' && at.endsWith('/pulls')) opened.push(JSON.parse(body) as { head: string; title: string });
      if (at.endsWith('/pulls/9') || req.method === 'POST') return res.end(JSON.stringify(pull()));
      if (at.endsWith('/pulls')) return res.end(JSON.stringify(opened.length ? [pull()] : []));
      res.end(at.includes('/status') ? '{"state":"","statuses":[]}' : '[]');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, server, opened };
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:worktree does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  // Someone new: nothing names a workspace, so it is ~/dev, and the app makes its own tracker beside the config.
  const ws = path.join(s.home, 'dev');
  const repo = path.join(ws, 'app');
  const f = await forge();
  delete s.env.STRAND_WORKSPACE;
  Object.assign(s.env, { STRAND_GITEA_URL: f.url, STRAND_GITEA_TOKEN: 'tok', STRAND_BRANCH_PREFIX: 'me' });
  const configFile = path.join(s.configDir, 'config.json');
  const config = () => JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
  const strand = async (...args: string[]) => (await run(process.execPath, [path.join(ROOT, 'src', 'cli', 'strand.ts'), ...args], s.env, ws)).trim();
  let ok = false;
  let launched: Launched | undefined;
  let hostPid: number | undefined;
  try {
    const origin = path.join(s.box, 'origin.git');
    const git = (dir: string, ...args: string[]) => run('git', ['-C', dir, ...args], s.env, s.box);
    mkdirSync(ws, { recursive: true });
    await git(s.box, 'init', '-q', '--bare', '-b', 'main', origin);
    await git(s.box, 'init', '-q', '-b', 'main', repo);
    writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    await git(repo, 'add', '.');
    await git(repo, 'commit', '-q', '-m', 'base');
    await git(repo, 'remote', 'add', 'origin', origin);
    await git(repo, 'push', '-q', 'origin', 'main');
    await git(repo, 'remote', 'set-head', 'origin', 'main');

    s.env.PATH = pathWithoutBut(s.box);
    if (!spawnSync('but', ['--version'], { env: s.env }).error) fail('but is still on PATH');
    if (existsSync(s.configDir)) fail('the sandbox is no first run');
    launched = await launchApp(electron, s.env, [ROOT]);
    let { app, page } = launched;
    await page.setViewportSize(WIDE);

    // The stand-in claude is an old version, so the first run opens on Setup.
    const tools = page.locator('section[aria-label="Tools"]');
    // One choice, in two sections: Tools while something is missing, and Git and pull requests always.
    const choice = page.locator('main').getByTestId('branches');
    const section = async (name: 'tools' | 'git') => {
      await page.evaluate((x) => void (location.hash = `#/settings/${x}`), name);
      await page.locator(`section[aria-label="${name === 'git' ? 'Git and pull requests' : 'Tools'}"]`).waitFor({ timeout: 20_000 });
      await choice.waitFor({ timeout: 20_000 });
    };
    const radio = (name: string, at = choice) => at.getByRole('radio', { name });
    await tools.getByText('Claude Code', { exact: true }).waitFor({ timeout: 20_000 });
    if (JSON.stringify(config()) !== '{"branches":"worktree"}') fail(`the first run saved ${JSON.stringify(config())}`);
    for (const where of ['git', 'tools'] as const) {
      await section(where);
      const at = choice;
      const names = await at.getByRole('radio').evaluateAll((els) => els.map((e) => (e as HTMLButtonElement & { labels: NodeListOf<HTMLLabelElement> }).labels[0]!.innerText.replace(/\s+/g, ' ')));
      const want = ['Git worktrees Default Each bead works in a folder of its own. Nothing to install.', 'GitButler Beads share the repo folder. Needs GitButler.'];
      if (names.join('|') !== want.join('|')) fail(`${where} offers ${names.join(' | ')}`);
      if (!(await radio('Git worktrees', at).isChecked())) fail(`${where}: git worktrees is not chosen`);
      await at.getByText('Applies to beads you start from now on.').waitFor();
    }
    const listed = await tools.locator('ul[aria-label="Tools"] h4').allTextContents();
    if (listed.join() !== 'Git,Beads (bd),Claude Code,GitHub CLI (gh)') fail(`Setup lists ${listed.join()}`);
    // The section also has the setting for its path, which is not part of the setup.
    const rest = [await choice.innerText(), await tools.locator('[data-setting="butPath"]').innerText()].reduce((text, part) => text.replace(part, ''), await tools.innerText());
    if (/gitbutler|\bbut\b/i.test(rest)) fail('Setup speaks of GitButler outside the choice');
    await shots(page, 'first-run', '[data-testid="branches"] >> nth=0');
    await expectWindowFit(page, 'Settings');
    console.log('First run: git worktrees are saved, Setup and Settings offer both with git worktrees first, and nothing asks for GitButler');

    const epic = (JSON.parse(await strand('new', 'First epic', '--type', 'epic', '--json')) as { id: string }).id;
    const make = async (title: string) =>
      (JSON.parse(await strand('new', title, '--type', 'task', '--repo', 'app', '--parent', epic, '--json', '--description', 'As a dev, I want b, so that c.', '--acceptance', '- [ ] b is there (check: true)')) as { id: string }).id;
    const id = await make('Add b');

    await page.getByRole('button', { name: 'Skip for now' }).click();
    await page.evaluate((h) => void (location.hash = h), `#/board/${encodeURIComponent(id)}`);
    await page.getByRole('button', { name: /^Start (specifying|session)$/ }).first().click();
    const wt = path.join(ws, 'wt', id);
    const started = () =>
      until('claude to start', 30_000, () => {
        const lines = existsSync(s.marker) ? readFileSync(s.marker, 'utf8').split('\n') : [];
        return lines.includes('--name') ? lines : undefined;
      });
    const lines = await started();
    hostPid = readHostFile(hostFile(hostDir(s.configDir, { STRAND_DEV: '1' }, 'linux')))?.pid ?? fail('no host.json after the session started');
    if (lines[1] !== wt) fail(`claude started in ${lines[1]}, not ${wt}`);
    console.log(`Starting the bead makes ${path.relative(ws, wt)} and starts claude there`);

    // What Claude does in Build, with the plugin's own hooks around it.
    const sid = lines[lines.indexOf('--session-id') + 1]!;
    const hook = (name: string, input: object): string => {
      const r = spawnSync(process.execPath, [path.join(ROOT, 'src', 'hooks', `${name}.ts`)], { env: s.env, encoding: 'utf8', input: JSON.stringify({ session_id: sid, cwd: wt, ...input }) });
      if (r.status !== 0 || r.stderr) fail(`${name}: ${r.stderr}`);
      return r.stdout;
    };
    const context = hook('session-start', { source: 'startup' }) + hook('user-prompt-submit', { prompt: 'Go on' });
    if (!context.includes(`Worktree: ${wt}`) || /gitbutler|\bbut (branch|commit|push)/i.test(context)) fail(`the hooks tell Claude:\n${context}`);
    await strand('approve', id);
    for (const command of ['git switch -q --no-track -c me/add-b origin/main', 'git add b.txt && git commit -q -m "Add b"']) {
      if (command.startsWith('git add')) writeFileSync(path.join(wt, 'b.txt'), 'two\n');
      const input = { tool_name: 'Bash', tool_input: { command } };
      const gate = hook('pre-tool-use', input);
      if (gate.includes('deny')) fail(`the gate refuses ${command}: ${gate}`);
      await run('sh', ['-c', command], s.env, wt);
      hook('post-tool-use', { ...input, tool_response: { stdout: '' } });
    }
    // The address names the forge and the repo; the push goes to the bare origin.
    await git(repo, 'remote', 'set-url', 'origin', `${f.url}/acme/app.git`);
    await git(repo, 'remote', 'set-url', '--push', 'origin', origin);
    const pr = await strand('pr', id, '--title', 'Add b', '--body', 'Adds b.');
    if (pr !== `${f.url}/acme/app/pulls/9` || f.opened[0]?.head !== 'me/add-b') fail(`strand pr says ${pr}, and the forge has ${JSON.stringify(f.opened)}`);
    if ((await git(origin, 'log', '-1', '--format=%s', 'me/add-b')).trim() !== 'Add b') fail('the branch is not on the remote');
    const audit = await strand('audit', 'app');
    if (!audit.startsWith('Worktrees: no drift.') || /gitbutler|\bbut\b/i.test(audit)) fail(`strand audit says ${audit}`);
    await page.locator('section.detail').getByText(/#9/).first().waitFor({ timeout: 30_000 });
    console.log('Build: a branch, a commit and an open pull request, with the hooks and the CLI, and the app shows it');

    const uncommitted = async () => {
      await page.getByRole('tab', { name: 'Diff', exact: true }).click();
      await page.getByRole('radio', { name: 'Uncommitted', exact: true }).click();
      await page.getByText("All uncommitted changes in this bead's own worktree of app.").waitFor({ timeout: 20_000 });
      const files = await page.locator('[data-diff-file]').evaluateAll((els) => els.map((e) => e.getAttribute('data-diff-file')));
      if (files.join() !== 'mine.ts') fail(`Uncommitted lists ${files.join()}`);
    };
    writeFileSync(path.join(wt, 'mine.ts'), 'export const mine = 1;\n');
    await uncommitted();
    await shots(page, 'diff', '[data-diff-file]');
    console.log("Diff: Uncommitted shows the worktree's file only, and says it is the bead's own");

    // GitButler, which is not installed. The install itself is a stand-in: nothing is downloaded.
    let installs = 0;
    let done = false;
    let chosen = false;
    const state = () => ({ tool: 'but', state: done ? 'done' : 'running', log: ['Downloading from gitbutler.com'], ...(chosen ? { chosen } : {}) });
    await page.route('**/api/setup/install', (r) => {
      installs++;
      chosen = (r.request().postDataJSON() as { choose?: boolean }).choose === true;
      return r.fulfill({ status: 202, json: { install: state() } });
    });
    await page.route('**/api/setup/install/but', (r) => r.fulfill({ json: state() }));
    await page.route('**/api/setup/install/but/choose', (r) => ((chosen = true), r.fulfill({ json: state() })));
    await page.route('**/api/settings', (r) => {
      // As the server does: a choice of git worktrees takes back what the install would save.
      if (r.request().method() === 'PUT' && (r.request().postDataJSON() as { branches?: string }).branches === 'worktree') chosen = false;
      return r.continue();
    });
    // This machine may have a GitButler of its own in its installer's folder, which setup finds without PATH: hide it.
    let own = false;
    await page.route('**/api/setup', async (r) => {
      const res = await r.fetch();
      const view = (await res.json()) as SetupView;
      own = view.tools.some((t) => t.name === 'but' && t.status !== 'missing');
      if (!done) view.tools = view.tools.map((t) => (t.name === 'but' ? { name: t.name, min: t.min, required: t.required, status: 'missing' } : t));
      await r.fulfill({ response: res, json: installs ? { ...view, install: state() } : view });
    });
    /** `text` is on the page once, in `at`. */
    const once = async (at: Locator, text: string, what: string) => {
      await at.getByText(text).waitFor({ timeout: 20_000 });
      const n = await page.getByText(text).count();
      if (n !== 1) fail(`${what}: "${text}" is on the page ${n} times`);
    };
    const missing = 'GitButler is not installed. Beads use git worktrees until it is.';
    await section('tools');
    // Both sections have it while a tool is missing. They show the same pick, and what it leads to.
    await radio('GitButler').click();
    for (const where of ['tools', 'git'] as const) {
      await section(where);
      await once(choice, missing, 'the offer');
      await once(choice, 'I accept the GitButler licence', 'the consent box');
      if (!(await radio('GitButler').isChecked())) fail(`${where} has lost the pick`);
    }
    const install = choice.getByRole('button', { name: 'Install GitButler' });
    if (await install.isEnabled()) fail('Install can be pressed before the licence is accepted');
    if (config().branches !== 'worktree') fail('GitButler is saved while it is missing');
    if (!own) {
      const refused = await api(page, '/api/settings', { method: 'PUT', body: { branches: 'gitbutler' } });
      if (refused.status !== 400 || !refused.text.includes('not installed')) fail(`the server takes GitButler: ${refused.status} ${refused.text}`);
    }
    await shots(page, 'gitbutler-missing', '[data-testid="offer-but"]');
    await expectWindowFit(page, 'the offer of GitButler');
    await radio('Git worktrees').click();
    await page.getByText(missing).waitFor({ state: 'detached' });
    await radio('GitButler').click();
    await choice.getByRole('checkbox').click();
    if ((installs as number) !== 0) fail('an install began without a press');
    await install.click();
    await once(choice, 'Installing GitButler…', 'the install');
    if (config().branches !== 'worktree') fail('GitButler is saved before it is installed');

    // Picked away from, the install still runs: the list of tools shows it. Picked again, the choice does.
    await radio('Git worktrees').click();
    await section('tools');
    await once(tools, 'Installing GitButler…', 'the install without the pick');
    if (await choice.getByText('Installing GitButler…').count()) fail('the choice shows an install it did not lead to');
    if (!(await tools.getByRole('button', { name: 'Check again' }).isDisabled())) fail('Check again can be pressed during an install');
    await until('the pick to be taken back', 10_000, () => !chosen || undefined);
    await shots(page, 'install-not-picked', 'section[aria-label="Tools"] [data-testid="install-log"]');
    await radio('GitButler').click();
    await once(choice, 'Installing GitButler…', 'the install picked again');
    await until('the pick to be made again', 10_000, () => chosen || undefined);

    // Leaving the page keeps the pick, and coming back shows it with its install.
    await page.evaluate(() => void (location.hash = '#/board'));
    await choice.waitFor({ state: 'detached' });
    await section('git');
    await once(choice, 'Installing GitButler…', 'the install after coming back');
    if (!(await radio('GitButler').isChecked())) fail('coming back lost the pick');
    const but = path.join(s.box, 'bin', 'but');
    writeFileSync(but, "#!/bin/sh\necho 'but 0.23.5'\n");
    chmodSync(but, 0o755);
    done = true;
    await once(choice, 'Saved.', 'the result');
    if (installs !== 1 || config().branches !== 'gitbutler' || !(await radio('GitButler').isChecked())) fail(`after the install the config has ${JSON.stringify(config())}`);
    await shots(page, 'gitbutler', '[data-testid="branches"]');
    console.log('GitButler: offered once, where it is picked; installed only with a press; a pick outlives the page, and one taken back does not');

    // The keyboard: an arrow key picks and saves, and the focus stays on the choice while it does.
    let held = 0;
    await page.route('**/api/settings', async (r) => {
      if (r.request().method() === 'PUT') held++, await new Promise((ok) => setTimeout(ok, 600));
      await r.fallback();
    });
    await radio('GitButler').focus();
    const focused = () => page.evaluate(() => (document.activeElement as HTMLButtonElement | null)?.value ?? 'nothing');
    for (const [key, value] of [['ArrowLeft', 'worktree'], ['ArrowRight', 'gitbutler']] as const) {
      const before = held;
      await page.keyboard.press(key, { delay: 60 });
      await until('the save', 10_000, () => held > before || undefined);
      if ((await focused()) !== value) fail(`during the save of ${value} the focus is on ${await focused()}`);
      await until(`${value} in the config`, 10_000, () => config().branches === value || undefined);
      await choice.getByText('Saved.').waitFor();
      if ((await focused()) !== value) fail(`after the save of ${value} the focus is on ${await focused()}`);
    }
    // Changed twice before the first is saved: the last one counts.
    await page.keyboard.press('ArrowLeft', { delay: 60 });
    await page.keyboard.press('ArrowRight', { delay: 60 });
    await page.waitForTimeout(2500);
    if (config().branches !== 'gitbutler' || !(await radio('GitButler').isChecked())) fail(`two quick changes ended on ${JSON.stringify(config())}`);
    await page.unrouteAll({ behavior: 'wait' });
    console.log('Keyboard: the focus stays on the choice while it is saved, and the last of two quick changes counts');

    // The bead in progress keeps its worktree. One started now is in the repo folder, and stays there after a switch back.
    await page.evaluate((h) => void (location.hash = h), `#/board/${encodeURIComponent(id)}`);
    await uncommitted();
    const next = await make('Add c');
    const dry = async (bead: string) => (JSON.parse((await strand('work', bead, '--json')).split('\n').at(-1)!) as { cwd: string }).cwd;
    s.env.STRAND_DRY_RUN_CLAUDE = '1'; // the command, and no session
    if ((await dry(id)) !== wt) fail('a new session of the first bead left its worktree');
    if ((await dry(next)) !== repo) fail('a bead started with GitButler is not in the repo folder');
    await page.evaluate(() => void (location.hash = '#/settings/git'));
    await radio('Git worktrees').click();
    await choice.getByText('Saved.').waitFor();
    if (config().branches !== 'worktree') fail('the switch back is not saved');
    if ((await dry(next)) !== repo) fail('the bead started with GitButler moved with the setting');
    const last = await make('Add d');
    if ((await dry(last)) !== path.join(ws, 'wt', last)) fail('a bead started after the switch has no worktree');
    delete s.env.STRAND_DRY_RUN_CLAUDE;
    console.log('A change applies to beads started after it, and both beads in progress stay where they began');

    const before = readFileSync(configFile, 'utf8');
    await quitApp(app);
    launched = await launchApp(electron, s.env, [ROOT]);
    ({ app, page } = launched);
    if (readFileSync(configFile, 'utf8') !== before) fail('the second start changed the config');
    await quitApp(app);
    launched = undefined;
    ok = true;
  } catch (e) {
    await launched?.page.screenshot({ path: path.join(s.box, 'failure.png') }).catch(() => undefined);
    throw e;
  } finally {
    if (launched) await quitApp(launched.app).catch(() => launched?.app.process().kill('SIGKILL'));
    await stopHost(s, hostPid);
    f.server.close();
    if (ok) rmSync(s.box, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else console.error(`sandbox kept for inspection: ${s.box}`);
  }
  console.log('PASS: someone new gets from the first run to an open pull request with no GitButler');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
