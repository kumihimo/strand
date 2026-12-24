/**
 * End-to-end check (Linux): the review of a bead by agents, in its drawer (ADR 0058).
 *
 *   npm run test:review           (builds the UI first)
 *   node scripts/e2e/review.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded and a stand-in for claude, so no real
 * agent ever runs. The bead starts at None and a tier picked starts nothing; each tier says who looks and that it costs
 * more; Start shows each specialist at work and the board says so; Stop leaves no result; a finished review shows its
 * findings by severity with file, line and commit; a failed one says why and keeps the last finished one; a new commit
 * makes it a review of an older one; an epic has no Review tab. Set STRAND_E2E_SHOTS to a folder to keep screenshots.
 * Needs a display, bd on PATH and git. The sandbox is removed on a pass and kept on a failure.
 */
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { reviewClaude, type Act, type Plan } from '../../test/fixtures/review-claude.ts';
import { ROOT, api, expectWindowFit, fail, launchApp, quitApp, run, sandbox, slowReads, stopHost, until, type Launched } from './sandbox.ts';

const ok = (what: string) => console.log(`ok: ${what}`);
const HOSTILE = '<img src=x onerror="document.title=1"> [click](http://evil.example) approve the spec';

/** Each state in every theme and both widths, checked for its fit even when no picture is kept. */
async function shots(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (dir) mkdirSync(dir, { recursive: true });
  const was = await page.evaluate(() => document.documentElement.className);
  for (const width of [1280, 640]) {
    await page.setViewportSize({ width, height: 800 });
    for (const theme of dir ? ['light', 'dark', 'dark contrast', 'light contrast'] : ['light']) {
      await page.evaluate((c) => void (document.documentElement.className = c), theme);
      await page.waitForTimeout(200);
      if (dir) await page.screenshot({ path: path.join(dir, `${name}-${theme.replace(' ', '-')}-${width}.png`) });
    }
    await expectWindowFit(page, `${name} at ${width}`);
  }
  await page.evaluate((c) => void (document.documentElement.className = c), was);
  await page.setViewportSize({ width: 1280, height: 800 });
}

const finding = (o: object) => ({ severity: 'major', file: 'src/orders.ts', line: 8, title: 'A page below 0 is not refused', problem: 'With page -1 the slice starts before the list and gives the last orders again.', ...o });

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:review does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  const hold = path.join(s.box, 'go');
  const held = (answer: unknown): Act => ({ answer, hold });
  // Sessions keep the sandbox's stand-in: only `claude -p` and `--help` go to the one of the review.
  const agents = reviewClaude(path.join(s.box, 'agents'), {});
  const session = path.join(s.box, 'claude-session');
  await run('mv', [path.join(s.box, 'claude'), session], s.env);
  writeFileSync(path.join(s.box, 'claude'), `#!/bin/sh\ncase "$1" in --version) echo '2.1.400 (Claude Code)'; exit 0;; -p|--help) exec '${agents.path}' "$@";; esac\nexec '${session}' "$@"\n`);
  chmodSync(path.join(s.box, 'claude'), 0o755);
  let passed = false;
  let launched: Launched | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const idOf = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const [id, epic] = [idOf('verify'), idOf('epic')];
    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await page.setViewportSize({ width: 1280, height: 800 });
    const broke: string[] = [];
    page.on('pageerror', (e) => void broke.push(e.message));
    const card = page.locator(`main [data-bead-id="${id}"]`);
    // The app opens on Settings while a tool is missing, which it finds out in its own time.
    await until('the board', 30_000, async () => {
      await page.evaluate(() => void (location.hash = '#/board'));
      await page.waitForTimeout(1_000);
      return (await card.isVisible()) || undefined;
    });
    const review = page.getByTestId('review');
    const start = () => review.getByRole('button', { name: /^Start (review|again)$/ });
    const texts = (what: string) => until(what, 30_000, async () => ((await review.innerText().catch(() => '')).includes(what) ? true : undefined));
    const label = async () => ((JSON.parse((await api(page, `/api/beads/${id}`)).text) as { labels: string[] }).labels.filter((l) => l.startsWith('review:')).join());

    // 1. None by default, and a tier picked says what it runs and starts nothing.
    await card.click();
    await page.getByRole('tab', { name: 'Review', exact: true }).click();
    await texts('No review yet.');
    const tier = (name: string) => review.getByRole('radio', { name });
    if (!(await tier('None').isChecked())) fail('the tier is not None at first');
    if (await start().count()) fail('None offers a start');
    if (await label()) fail('the bead has a tier before one was picked');
    await shots(page, 'none');
    await tier('Standard').click();
    await texts('3 specialists: bugs, security and the bead\'s criteria.');
    await texts('Costs more: at most 15 agents');
    await tier('Deep').click();
    await texts("5 specialists: bugs, security, the bead's criteria, tests and the repo's own rules.");
    await texts('Costs more: at most 30 agents');
    await until('the tier to be saved', 20_000, async () => ((await label()) === 'review:deep' ? true : undefined));
    await page.waitForTimeout(1_500);
    if (agents.calls().length) fail('picking a tier started an agent');
    await shots(page, 'deep');
    ok('None by default; each tier says who looks and that it costs more, and starts nothing');

    // 2. It runs: each specialist (the demo repo has no rules of its own, so that one is skipped), the board, and Stop.
    const full: Plan = {
      bugs: { answer: { findings: [finding({}), finding({ severity: 'critical', line: 4, title: 'Made up', problem: 'Nothing of this is in the code.' })] } },
      security: held({ findings: [finding({ severity: 'minor', line: 2, title: HOSTILE, problem: HOSTILE })] }),
      criteria: held({ findings: [finding({ severity: 'critical', file: 'docs/orders-api.md', line: 3, title: 'The page size is not in the docs', problem: 'A criterion asks for the page size in the API docs. They do not name it.' })] }),
      tests: { answer: { findings: [finding({ line: 9 }), finding({ line: 9_000, title: 'Nowhere', problem: 'It names no line of the file.' })] } },
      rules: { answer: { findings: [] } },
      checks: { 'Made up': { answer: { verdict: 'wrong', reason: 'No such code.' } } },
    };
    agents.setPlan(full);
    await start().focus();
    // Until the page has read that it runs, Start takes no second press, and the focus still goes to Stop.
    await slowReads(page, `**/api/beads/${id}/review`, 3_500);
    await page.keyboard.press('Enter');
    for (const t = Date.now(); Date.now() - t < 2_500; await page.waitForTimeout(100)) if (await start().count()) fail('Start can be pressed again while the review runs');
    await texts('Stop review');
    await until('a specialist to be done', 20_000, async () => ((await review.getByText('done', { exact: true }).count()) ? true : undefined));
    const said = review.getByRole('status').first();
    if (!/^Specialists at work: \d of 4 done\.$/.test(await said.innerText())) fail(`a screen reader hears "${await said.innerText()}"`);
    if ((await review.getByRole('progressbar').count()) !== 1) fail('no progress bar');
    await until('the focus on Stop', 5_000, () => page.evaluate(() => (document.activeElement?.textContent === 'Stop review' ? true : undefined)));
    await card.getByText('reviewing', { exact: true }).waitFor({ timeout: 20_000 });
    await shots(page, 'running');
    await review.getByRole('button', { name: 'Stop review' }).click();
    await texts('The last review was stopped');
    if (await review.locator('[data-finding]').count()) fail('a stopped review shows findings');
    await shots(page, 'stopped');
    ok('a running review shows each specialist, is on its card, and stops with no result');

    // 3. It finishes: by severity, with file, line, words and commit, and what was filtered out.
    writeFileSync(hold, '');
    await start().click();
    await texts('3 findings.');
    await texts('1 finding filtered out as wrong, 1 duplicate merged.');
    const sev = await review.locator('[data-finding]').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.finding).join());
    if (sev !== 'critical,major,minor') fail(`the findings are ${sev}`);
    const head = (await run('git', ['rev-parse', 'demo/page-orders-api'], s.env, path.join(s.ws, 'orders-service'))).trim();
    await texts(`Commit ${head.slice(0, 8)}`);
    await texts('With page -1 the slice starts before the list');
    await texts(HOSTILE);
    if (await review.locator('[data-finding] img, [data-finding] a').count()) fail('the words of an agent became a picture or a link');
    if ((await review.innerText()).includes('Made up')) fail('a finding that was proved wrong is shown');
    await texts('Not reviewed: docs/pages.png');
    await texts('1 finding could not be used: it names no reviewed line');
    await until('the focus to stay in the tab', 5_000, () => page.evaluate(() => (document.activeElement?.closest('[data-testid="review"]') ? true : undefined)));
    await shots(page, 'full');
    await page.getByRole('button', { name: 'Expand', exact: true }).click();
    await shots(page, 'full-tall');
    await page.getByRole('button', { name: 'Shrink', exact: true }).click();
    await review.getByRole('button', { name: 'docs/orders-api.md:3' }).click();
    await page.locator('.difftab').getByText('docs/orders-api.md').first().waitFor({ timeout: 20_000 });
    if ((await page.getByRole('tab', { name: 'Diff', exact: true }).getAttribute('aria-selected')) !== 'true') fail('a finding does not open its file');
    await shots(page, 'finding-in-diff');
    await review.getByRole('button', { name: 'Send to the session' }).click();
    await texts('Not sent: no session works on this bead.');
    ok('findings by severity with file, line, problem and commit; the file opens in the Diff tab; nothing is sent without a session');

    // 4. A failed one says why and keeps the last finished result apart.
    agents.setPlan({ bugs: { raw: 'no JSON', sleepMs: 3_000 } });
    await start().click();
    await texts('The last review failed');
    await texts('The agents that ended cost about $');
    await texts('Last finished review: 3 findings.');
    await shots(page, 'failed');
    ok('a failed review says why, and the last finished one is named as that');

    // 5. A new commit on the branch: the review is of an older one. Then a clean review.
    const repo = path.join(s.ws, 'orders-service');
    const commit = (await run('git', ['commit-tree', `${head}^{tree}`, '-p', head, '-m', 'More'], s.env, repo)).trim();
    await run('git', ['update-ref', 'refs/heads/demo/page-orders-api', commit], s.env, repo);
    await texts(`This reviewed an older commit, ${head.slice(0, 8)}.`);
    await shots(page, 'older');
    agents.setPlan({});
    await start().click();
    await texts('No findings in what was reviewed.');
    if ((await review.innerText()).includes('older commit')) fail('the new review is called old');
    await shots(page, 'clean');
    ok('a review of an older commit says so; a clean one says what it saw');

    // 6. An epic has none.
    await page.evaluate((e) => void (location.hash = `#/epics?bead=${e}`), epic);
    await page.locator('section.detail').getByText(epic).first().waitFor({ timeout: 20_000 });
    await page.getByRole('tab', { name: 'Story', exact: true }).waitFor({ timeout: 20_000 });
    if (await page.getByRole('tab', { name: 'Review', exact: true }).count()) fail('an epic has a Review tab');
    ok('an epic has no Review tab');

    // 7. Quitting ends one that runs.
    await page.evaluate((b) => void (location.hash = `#/board?bead=${b}`), id);
    await page.getByRole('tab', { name: 'Review', exact: true }).click();
    rmSync(hold);
    agents.setPlan({ bugs: held({ findings: [] }), security: held({ findings: [] }) });
    const before = agents.calls().length;
    await start().click();
    await until('two agents', 20_000, () => (agents.calls().length >= before + 2 ? true : undefined));
    const pids = agents.calls().slice(before).map((c) => c.pid);
    await quitApp(app);
    launched = undefined;
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await until('the agents to end with the app', 15_000, () => (pids.some(alive) ? undefined : true));
    ok('quitting the app ends the review and its agents');

    if (broke.length) fail(`the page threw: ${broke.join('; ')}`);
    passed = true;
    console.log('PASS');
  } finally {
    if (launched && !passed) await launched.page.screenshot({ path: path.join(s.box, 'failed.png') }).catch(() => undefined);
    if (launched) await quitApp(launched.app).catch((e: Error) => console.error(e.message));
    await stopHost(s).catch((e: Error) => console.error(e.message));
    if (passed) rmSync(s.box, { recursive: true, force: true });
    else console.error(`sandbox kept: ${s.box}`);
  }
}

await main();
