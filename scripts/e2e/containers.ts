/**
 * End-to-end check (Linux): epics and milestones made, opened, edited, filled, closed, reopened and deleted in the app.
 *
 *   npm run test:containers           (builds the UI first)
 *   node scripts/e2e/containers.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded. What each step wrote is read back
 * from the tracker with bd. Set STRAND_E2E_SHOTS to a folder to keep screenshots, light and dark, wide and narrow.
 * Needs a display, bd on PATH and git. The sandbox is removed on a pass and kept on a failure.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { ROOT, api, expectWindowFit, fail, launchApp, quitApp, run, sandbox, stopHost, until, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.STRAND_E2E_SHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const [size, viewport] of [['wide', WIDE], ['narrow', NARROW]] as const) {
    await page.setViewportSize(viewport);
    for (const theme of ['light', 'dark'] as const) {
      await page.evaluate((dark) => void document.documentElement.classList.toggle('dark', dark), theme === 'dark');
      await page.waitForTimeout(300);
      await page.screenshot({ path: path.join(dir, `${name}-${size}-${theme}.png`) });
    }
  }
  await page.evaluate(() => void document.documentElement.classList.remove('dark'));
  await page.setViewportSize(WIDE);
}

const same = (what: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};

type Row = { id: string; title: string; status: string; priority: number; issue_type: string; description?: string; due_at?: string; labels?: string[]; parent?: string };

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:containers does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  let ok = false;
  let launched: Launched | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const seed = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const [epic, bug, verify, chore] = [seed('epic'), seed('bug'), seed('verify'), seed('chore')];
    const tracker = path.join(s.ws, 'tracker');
    const rows = async () => JSON.parse(await run('bd', ['list', '--all', '--limit', '0', '--json'], { ...s.env, BEADS_DIR: path.join(tracker, '.beads') }, tracker)) as Row[];
    const row = async (id: string) => (await rows()).find((r) => r.id === id);
    const inMilestone = async (id: string) => (await rows()).filter((r) => r.labels?.includes(`milestone:${id}`)).map((r) => r.id).sort();

    launched = await launchApp(electron, s.env, [ROOT]);
    const { page } = launched;
    await page.setViewportSize(WIDE);
    const broke: string[] = [];
    page.on('pageerror', (e) => void broke.push(e.message));
    await page.getByRole('button', { name: 'Skip for now' }).click();

    const main = page.locator('main');
    const button = (name: string | RegExp) => main.getByRole('button', { name, exact: typeof name === 'string' });
    const dialog = page.getByRole('dialog');
    const question = page.getByRole('alertdialog');
    const go = (h: string) => page.evaluate((x) => void (location.hash = x), h);
    const gone = async (what: string, l = question) => l.waitFor({ state: 'detached', timeout: 30_000 }).catch(() => fail(`${what}: the dialog is still open`));
    /** One of the Actions menu, on the page (or in the drawer). */
    const act = async (name: string, where = main.locator('section .epics')) => {
      await where.getByRole('button', { name: 'Actions' }).click();
      await page.getByRole('menuitem', { name: new RegExp(`^${name}`) }).click();
    };
    /** The id of the one a form has just made: its page shows it. */
    const made = async (title: string) => {
      await gone(`New ${title}`, dialog);
      return until(`${title} in the tracker`, 20_000, async () => (await rows()).find((r) => r.title === title)?.id);
    };
    const openDrawer = async (id: string) => {
      await main.getByRole('link', { name: id, exact: true }).or(main.locator('[title^="Open the"]').filter({ hasText: id })).first().click();
      await page.locator(`section.detail[aria-label^="Bead ${id}:"]`).waitFor();
    };
    const closeDrawer = async () => {
      await page.getByRole('button', { name: 'Close the bead' }).click();
      await page.locator('.pagecol > .detail:not(.empty)').waitFor({ state: 'detached' });
    };

    // AT-1: one of each from its own page.
    await go('#/milestones');
    await button('New milestone').click();
    await dialog.getByText('New milestone').waitFor();
    same('the fields of New milestone', await dialog.locator('label').allTextContents(), ['Title', 'Story (optional)', 'Priority', 'Due date (optional)']);
    await shot(page, 'new-milestone');
    await dialog.getByRole('button', { name: 'Create' }).click();
    await dialog.locator('#nb-title-err').waitFor();
    await dialog.locator('#nb-title').fill('First release');
    await dialog.locator('#nb-desc').fill('What a first customer needs.');
    await dialog.locator('#nb-pri').selectOption('1');
    await dialog.locator('#nb-due').fill('2030-03-01');
    await dialog.getByRole('button', { name: 'Create' }).click();
    const ms = await made('First release');
    const m = (await row(ms))!;
    same('the new milestone', [m.issue_type, m.priority, m.description, m.due_at?.slice(0, 10)], ['milestone', 1, 'What a first customer needs.', '2030-03-01']);
    await main.getByRole('heading', { name: 'First release' }).waitFor();
    await openDrawer(ms);
    await shot(page, 'milestone-drawer');
    await closeDrawer();

    await go('#/epics');
    await button('New epic').click();
    await dialog.getByText('New epic').waitFor();
    await dialog.locator('#nb-title').fill('Partner exports');
    await dialog.locator('#nb-desc').fill('Partners read our orders.');
    await dialog.locator('#nb-pri').selectOption('0');
    await dialog.locator('#nb-parent').selectOption(epic);
    await dialog.locator('#nb-milestone').selectOption(ms);
    await shot(page, 'new-epic');
    await dialog.getByRole('button', { name: 'Create' }).click();
    const sub = await made('Partner exports');
    const e = (await row(sub))!;
    same('the new epic', [e.issue_type, e.priority, e.description, e.parent, e.labels], ['epic', 0, 'Partners read our orders.', epic, [`milestone:${ms}`]]);
    await main.getByRole('heading', { name: 'Partner exports' }).waitFor();
    console.log('AT-1: New milestone and New epic make one with a title, story and priority; the epic has its parent and milestone');

    // AT-2: opened and edited from its own page, with its own fields.
    await openDrawer(sub);
    await shot(page, 'epic-drawer');
    await closeDrawer();
    await button('Edit').click();
    await page.locator('#eb-title').waitFor();
    same('an epic has no type or due date to edit', await page.locator('#eb-type, #eb-due').count(), 0);
    await page.locator('#eb-title').fill('Exports for partners');
    await page.locator('#eb-priority').selectOption('2');
    await shot(page, 'edit-epic');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await gone('Edit', dialog);
    same('the edited epic', [(await row(sub))!.title, (await row(sub))!.priority], ['Exports for partners', 2]);
    await go(`#/milestones/${ms}`);
    await main.getByRole('heading', { name: 'First release' }).waitFor();
    await button('Edit').click();
    await page.locator('#eb-due').waitFor();
    same('a milestone has no parent, criteria, type or milestone to edit', await page.locator('#eb-parent, #eb-acceptance, #eb-type, #eb-milestone, #eb-repos').count(), 0);
    await page.locator('#eb-due').fill('2030-04-01');
    await shot(page, 'edit-milestone');
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    await gone('Edit', dialog);
    same('the edited milestone', (await row(ms))!.due_at?.slice(0, 10), '2030-04-01');
    console.log('AT-2: each opens from its page and is edited there, with only the fields it has');

    // AT-3: beads in and out, of a milestone and of an epic.
    const add = async (ids: string[], name: string) => {
      await button('Add beads').click();
      await dialog.getByLabel('Closed beads too').click();
      for (const id of ids) await dialog.getByLabel(`Add ${id}`, { exact: true }).click();
      await shot(page, name);
      await dialog.getByRole('button', { name: ids.length === 1 ? 'Add 1 bead' : `Add ${ids.length} beads` }).click();
      await gone('Add beads', dialog);
    };
    await add([bug, verify, chore], 'add-to-milestone');
    same('the beads of the milestone', await inMilestone(ms), [bug, verify, chore, sub].sort());
    await button(`Remove ${verify} from the milestone`).click();
    await until('the bead without a milestone', 20_000, async () => ((await inMilestone(ms)).includes(verify) ? undefined : true));
    same('after Remove', await inMilestone(ms), [bug, chore, sub].sort());
    await shot(page, 'milestone-page');
    await go(`#/epics/${sub}`);
    await main.getByRole('heading', { name: 'Exports for partners' }).waitFor();
    await add([bug, verify], 'add-to-epic');
    same('the beads of the epic', (await rows()).filter((r) => r.parent === sub).map((r) => r.id).sort(), [bug, verify].sort());
    await button(`Remove ${verify} from the epic`).click();
    await until('the bead without an epic', 20_000, async () => ((await row(verify))!.parent ? undefined : true));
    await shot(page, 'epic-page');
    console.log('AT-3: Add beads and Remove put beads in an epic and a milestone and take them out');

    // AT-4: a close names the open beads and asks; the list agreed to is the list at the write.
    await act('Close');
    await question.waitFor();
    same('the beads the question names', (await question.locator('li').allTextContents()).map((x) => x.split(' ')[0]), [bug]);
    await shot(page, 'close-epic');
    await question.getByRole('button', { name: 'Cancel' }).click();
    await gone('Cancel');
    same('after Cancel', (await row(sub))!.status, 'open');
    await act('Close');
    await question.waitFor();
    same('a bead added meanwhile', (await api(page, '/api/epics/assign', { method: 'POST', body: { ids: [verify], epic: sub } })).status, 200);
    await question.getByRole('button', { name: 'Close epic' }).click();
    await question.getByText('This changed since you were asked.').waitFor();
    same('the beads it names now', (await question.locator('li').allTextContents()).map((x) => x.split(' ')[0]).sort(), [bug, verify].sort());
    same('not closed yet', (await row(sub))!.status, 'open');
    await question.getByRole('button', { name: 'Close epic' }).click();
    await gone('Close epic');
    same('the epic, and the bead in it', [(await row(sub))!.status, (await row(bug))!.status], ['closed', 'open']);
    await button('Edit').waitFor({ state: 'detached' });
    await shot(page, 'epic-closed');
    // AT-2: reopened from the same page, and the same for a milestone.
    await act('Reopen');
    await until('the epic open again', 20_000, async () => ((await row(sub))!.status === 'open' ? true : undefined));
    await go(`#/milestones/${ms}`);
    await main.getByRole('heading', { name: 'First release' }).waitFor();
    await act('Close');
    await question.getByRole('button', { name: 'Close milestone' }).click();
    await gone('Close milestone');
    same('the milestone', (await row(ms))!.status, 'closed');
    await act('Reopen');
    await until('the milestone open again', 20_000, async () => ((await row(ms))!.status === 'open' ? true : undefined));
    console.log('AT-2, AT-4: closing names the open beads, asks, asks again when they changed, and closes none of them; Reopen undoes it');

    // AT-5: an epic with children is refused; a milestone's beads lose only their milestone.
    await go(`#/epics/${sub}`);
    await main.getByRole('heading', { name: 'Exports for partners' }).waitFor();
    await button('Edit').waitFor();
    await main.locator('section .epics').getByRole('button', { name: 'Actions' }).click();
    const del = page.getByRole('menuitem', { name: /^Delete/ });
    same('Delete of an epic with children', await del.getAttribute('aria-disabled'), 'true');
    if (!/Has 2 child beads\./.test((await del.textContent())!)) fail(`Delete says no reason: ${await del.textContent()}`);
    await shot(page, 'delete-refused');
    await page.keyboard.press('Escape');
    const before = (await rows()).filter((r) => r.id !== ms).map((r) => [r.id, r.status, r.parent, (r.labels ?? []).filter((l) => l !== `milestone:${ms}`)]).sort();
    await go(`#/milestones/${ms}`);
    await main.getByRole('heading', { name: 'First release' }).waitFor();
    await act('Delete');
    await question.waitFor();
    same('the beads that lose their milestone', (await question.locator('li').allTextContents()).map((x) => x.split(' ')[0]).sort(), [bug, chore, sub].sort());
    await shot(page, 'delete-milestone');
    await question.getByRole('button', { name: 'Delete milestone' }).click();
    await gone('Delete milestone');
    same('every other bead', (await rows()).map((r) => [r.id, r.status, r.parent, r.labels ?? []]).sort(), before);
    // An empty epic goes, from its drawer.
    for (const id of [bug, verify]) same('moved out', (await api(page, '/api/epics/assign', { method: 'POST', body: { ids: [id], epic } })).status, 200);
    await go(`#/epics?bead=${sub}`);
    const drawer = page.locator(`section.detail[aria-label^="Bead ${sub}:"]`);
    await drawer.waitFor();
    await until('Delete to be allowed', 30_000, async () => {
      await drawer.getByRole('button', { name: 'Actions' }).click();
      const off = await del.getAttribute('aria-disabled');
      if (off !== 'true') return true;
      await page.keyboard.press('Escape');
      await page.reload();
      await drawer.waitFor();
      return undefined;
    });
    await del.click();
    await question.getByRole('button', { name: 'Delete epic' }).click();
    await gone('Delete epic');
    same('the epic', await row(sub), undefined);
    await drawer.waitFor({ state: 'detached' });
    console.log('AT-5: delete asks and names what it affects, refuses an epic with children, and deletes no bead inside');

    // From the plain address of each page, which shows the first in the list, while the order changes elsewhere.
    const bd = (...a: string[]) => run('bd', a, { ...s.env, BEADS_DIR: path.join(tracker, '.beads') }, tracker);
    const bdNew = async (title: string, type: string, ...more: string[]) => (JSON.parse(await bd('create', `--title=${title}`, '-t', type, '--json', ...more)) as Row).id;
    const focused = (what: string, name: string) =>
      until(`${what}: the focus on ${name}`, 10_000, () => page.evaluate((n) => {
        const a = document.activeElement as HTMLElement | null;
        return a?.tagName === 'BUTTON' && a.textContent?.trim() === n ? true : undefined;
      }, name)).catch(async (e) => fail(`${(e as Error).message}, it is on ${await page.evaluate(() => `${document.activeElement?.tagName} ${document.activeElement?.textContent?.slice(0, 40)}`)}`));
    /** The Actions menu by keys, so the focus is where it would be without a pointer. */
    const byKeys = async (name: string) => {
      await main.locator('section .epics').getByRole('button', { name: 'Actions' }).focus();
      await page.keyboard.press('Enter');
      await page.getByRole('menuitem', { name: new RegExp(`^${name}`) }).focus();
      await page.keyboard.press('Enter');
    };
    const statusOf = async (id: string) => (await row(id))?.status;
    for (const kind of ['epic', 'milestone'] as const) {
      const list = kind === 'epic' ? 'Epic list' : 'Milestone list';
      const first = kind === 'epic' ? epic : await bdNew('Shown first', 'milestone', '--due=2031-01-01');
      const title = (await row(first))!.title;
      const loose = await bdNew(`Loose for ${kind}`, 'task');
      const shut = await bdNew(`Shut for ${kind}`, 'task');
      await bd('close', shut);
      const doomed = await bdNew(`Doomed for ${kind}`, 'task');
      const plain = `#/${kind}s`;
      const heading = (text: string) => main.locator('section .epics').getByRole('heading', { name: text, exact: true });
      const listed = (text: string) => main.locator(`nav[aria-label="${list}"]`).getByText(text, { exact: true }).waitFor({ state: 'attached', timeout: 60_000 });
      /** One that sorts before the one on screen. */
      const sooner = (text: string) => (kind === 'epic' ? bdNew(text, 'epic', '-p', '0') : bdNew(text, 'milestone', '--due=2029-01-01'));
      await go('#/board');
      await go(plain);
      await page.reload();
      await heading(title).waitFor();

      // The Edit form, open while another one comes first.
      await button('Edit').click();
      await page.locator('#eb-description').fill('Typed before the list changed');
      const one = await sooner(`Sorts first ${kind}`);
      await listed(`Sorts first ${kind}`);
      same('the text in the form after the list changed', await page.locator('#eb-description').inputValue(), 'Typed before the list changed');
      await page.locator('#eb-priority').selectOption('3');
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      await gone('Edit', dialog);
      await main.getByText(/^Saved: /).waitFor();
      await focused('after Save', 'Edit');
      await heading(title).waitFor();
      same('the one edited', [(await row(first))!.priority, (await row(first))!.description], [3, 'Typed before the list changed']);

      // Add beads, open while another one comes first. A bead deleted elsewhere loses its tick; a closed one keeps its row.
      await page.reload();
      await heading(`Sorts first ${kind}`).waitFor();
      await button('Add beads').click();
      await dialog.getByLabel('Closed beads too').click();
      for (const id of [loose, shut, doomed]) await dialog.getByLabel(`Add ${id}`, { exact: true }).click();
      await dialog.getByLabel('Closed beads too').click();
      same('the row of a ticked closed bead', await dialog.getByLabel(`Add ${shut}`, { exact: true }).count(), 1);
      const two = kind === 'epic' ? await bdNew('Ahead of it epic', 'epic', '-p', '0') : await bdNew('Ahead of it milestone', 'milestone', '--due=2028-01-01');
      if (kind === 'epic') await bd('update', one, '--priority=1');
      await listed(`Ahead of it ${kind}`);
      await bd('delete', doomed, '--force');
      await dialog.getByRole('button', { name: 'Add 3 beads' }).click();
      await dialog.getByText(`bead ${doomed} not found`).waitFor();
      await dialog.getByRole('button', { name: 'Add 2 beads' }).click();
      await gone('Add beads', dialog);
      const placed = (await rows()).filter((r) => [loose, shut].includes(r.id)).map((r) => (kind === 'epic' ? r.parent : r.labels?.[0]));
      same(`where the beads went`, placed, kind === 'epic' ? [one, one] : [`milestone:${one}`, `milestone:${one}`]);
      await heading(`Sorts first ${kind}`).waitFor();
      await focused('after Add beads', 'Add beads');

      // Back from another one goes to the one the plain address showed.
      await go(`${plain}/${two}`);
      await heading(`Ahead of it ${kind}`).waitFor();
      await page.evaluate(() => history.back());
      await heading(`Sorts first ${kind}`).waitFor();
      await go(`${plain}/${two}`);
      await heading(`Ahead of it ${kind}`).waitFor();

      // The focus after each action, and the warning of a delete.
      await byKeys('Close');
      await until('closed', 20_000, async () => ((await statusOf(two)) === 'closed' ? true : undefined));
      await focused('after Close', 'Actions');
      await byKeys('Reopen');
      await until('reopened', 20_000, async () => ((await statusOf(two)) === 'open' ? true : undefined));
      await focused('after Reopen', 'Actions');
      const warning = `Deleted ${two}. 1 transcript(s) could not be archived now; strand archive tries again.`;
      await page.route('**/api/containers/*/delete', async (r) => {
        const res = await r.fetch();
        await r.fulfill({ response: res, json: { ...((await res.json()) as object), ...(res.ok() ? { warning } : {}) } });
      });
      await byKeys('Delete');
      await question.getByRole('button', { name: `Delete ${kind}` }).click();
      await gone(`Delete ${kind}`);
      await page.unroute('**/api/containers/*/delete');
      await page.getByText(warning).waitFor();
      await focused('after Delete', `New ${kind}`);
      await shot(page, `delete-warning-${kind}`);
      await page.getByRole('button', { name: 'Dismiss' }).click();

      // One deleted elsewhere under an open form: the text stays, and only a yes drops it.
      const lost = await sooner(`Goes away ${kind}`);
      await go(`${plain}/${lost}`);
      await heading(`Goes away ${kind}`).waitFor({ timeout: 60_000 });
      await button('Edit').click();
      await page.locator('#eb-description').fill('Nobody else has this text');
      await bd('delete', lost, '--force');
      await main.locator(`nav[aria-label="${list}"]`).getByText(`Goes away ${kind}`).waitFor({ state: 'detached', timeout: 60_000 });
      same('the text of one that is gone', await page.locator('#eb-description').inputValue(), 'Nobody else has this text');
      await dialog.getByRole('button', { name: 'Save', exact: true }).click();
      await dialog.getByText(/not found/).first().waitFor();
      await shot(page, `edit-gone-${kind}`);
      await page.keyboard.press('Escape');
      await question.getByRole('button', { name: 'Discard' }).click();
      await gone('Edit of one that is gone', dialog);
      await focused('after Discard', `New ${kind}`);
    }
    console.log('From the plain addresses: the one on screen stays, dialogs keep theirs, typed text stays, and the focus and the warning are where they belong');

    for (const h of ['#/epics', '#/milestones']) {
      await go(h);
      for (const viewport of [WIDE, NARROW]) {
        await page.setViewportSize(viewport);
        await expectWindowFit(page, `${h} at ${viewport.width}`);
      }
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
  console.log('PASS: epics and milestones, from New to Delete');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
