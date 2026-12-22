/**
 * End-to-end check (Linux): git worktree mode in the desktop app (ADR 0043).
 *
 *   npm run test:worktree           (builds the UI first)
 *   node scripts/e2e/worktree.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded, a stand-in for claude, and no `but`
 * on PATH. Picks worktree in Settings, starts a bead from its detail, and reads its Diff tab. Set STRAND_E2E_SHOTS to
 * a folder to keep screenshots, light and dark, wide and narrow. Needs a display, bd on PATH and git. The sandbox is
 * removed on a pass and kept on a failure.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostDir, hostFile } from '../../src/host/paths.ts';
import { ROOT, fail, launchApp, quitApp, run, sandbox, stopHost, until, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };

/** A screenshot in light and dark, at 1280x800 and at a narrow width, with `at` in view. */
async function shots(page: Page, name: string, at: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((dark) => void document.documentElement.classList.toggle('dark', dark), theme === 'dark');
      await page.locator(at).first().scrollIntoViewIfNeeded();
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(dir, `${name}-${size}-${theme}.png`) });
    }
  }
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

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:worktree does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  let ok = false;
  let launched: Launched | undefined;
  let hostPid: number | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = /\bspecify=(\S+)/.exec(seeded)?.[1] ?? fail(`no specify bead in the seed output:\n${seeded}`);
    s.env.PATH = pathWithoutBut(s.box);
    if (!spawnSync('but', ['--version'], { env: s.env }).error) fail('but is still on PATH');
    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await page.setViewportSize(WIDE);

    await page.evaluate(() => void (location.hash = '#/settings'));
    const branches = page.getByLabel('Branches', { exact: true });
    await branches.waitFor({ timeout: 20_000 });
    await branches.selectOption('worktree');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText(/^Saved to/).last().waitFor();
    const config = JSON.parse(readFileSync(path.join(s.configDir, 'config.json'), 'utf8')) as { branches?: string };
    if (config.branches !== 'worktree') fail(`the config has branches ${config.branches}`);
    await page.reload();
    await page.getByText('Not needed: branches are made with git worktrees').waitFor({ timeout: 20_000 });
    await shots(page, 'settings', 'text=gitbutler: beads share');
    console.log('Settings: Branches is saved, and but is shown as not needed');

    await page.evaluate((h) => void (location.hash = h), `#/board/${encodeURIComponent(id)}`);
    await page.getByRole('button', { name: /^Start (specifying|session)$/ }).first().click();
    const wt = path.join(s.ws, 'wt', id);
    const cwd = await until('claude to start', 30_000, () => {
      const lines = existsSync(s.marker) ? readFileSync(s.marker, 'utf8').split('\n') : [];
      return lines.includes('--name') ? lines[1] : undefined;
    });
    hostPid = readHostFile(hostFile(hostDir(s.configDir, { STRAND_DEV: '1' }, 'linux')))?.pid ?? fail('no host.json after the session started');
    if (cwd !== wt) fail(`claude started in ${cwd}, not ${wt}`);
    console.log(`Starting the bead makes ${path.relative(s.ws, wt)} and starts claude there`);

    writeFileSync(path.join(wt, 'mine.ts'), 'export const mine = 1;\n');
    await page.getByRole('tab', { name: 'Diff', exact: true }).click();
    await page.getByRole('button', { name: 'Uncommitted', exact: true }).click();
    await page.getByText("All uncommitted changes in this bead's own worktree of orders-service.").waitFor({ timeout: 20_000 });
    const files = await page.locator('[data-diff-file]').evaluateAll((els) => els.map((e) => e.getAttribute('data-diff-file')));
    if (files.join() !== 'mine.ts') fail(`Uncommitted lists ${files.join()}`);
    await shots(page, 'diff', '[data-diff-file]');
    console.log("Diff: Uncommitted shows the worktree's file only, and says it is the bead's own");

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
  console.log('PASS: git worktree mode in the app');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
