/**
 * End-to-end check (Linux): the question the page asks before something is lost or ended.
 *
 *   npm run test:questions           (builds the UI first)
 *   node scripts/e2e/questions.ts    (with dist/ui already built)
 *
 * Launches the app from this checkout in a sandbox with the demo workspace seeded and a stand-in for claude. While a
 * question is open, no key, menu command or move does anything; the focus starts on the safe button and goes back to
 * the text; a Yes is good for one move only; every form with typed text asks; End host asks again when a session has
 * started meanwhile. Set STRAND_E2E_SHOTS to a folder to keep screenshots. Needs a display, bd on PATH and git. The
 * sandbox is removed on a pass and kept on a failure.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Locator, Page } from 'playwright-core';
import { ROOT, api, fail, launchApp, quitApp, run, sandbox, standIn, stopHost, until, type Launched } from './sandbox.ts';

const WIDE = { width: 1280, height: 800 };
const NARROW = { width: 640, height: 800 };
const SHORT = { width: 640, height: 500 };

const hash = (page: Page) => page.evaluate(() => location.hash);
const focused = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement).getAttribute('aria-label') ?? (document.activeElement as HTMLElement).innerText?.trim());

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  if (!existsSync(path.join(ROOT, 'dist', 'ui', 'index.html'))) fail('no dist/ui: run npm run build:ui (npm run test:questions does)');
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  standIn(s);
  let ok = false;
  let launched: Launched | undefined;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const id = (name: string) => new RegExp(`\\b${name}=(\\S+)`).exec(seeded)?.[1] ?? fail(`no ${name} bead in the seed output:\n${seeded}`);
    const [build, verify, specify] = [id('build'), id('verify'), id('specify')];
    launched = await launchApp(electron, s.env, [ROOT]);
    const { app, page } = launched;
    await page.setViewportSize(WIDE);
    const broke: string[] = [];
    page.on('pageerror', (e) => void broke.push(e.message));
    // The system's own question: the script says what it answers.
    page.on('dialog', (d) => void d.dismiss().catch(() => undefined));
    await app.evaluate(({ dialog }) => {
      const g = globalThis as unknown as { asked: string[] };
      g.asked = [];
      dialog.showMessageBoxSync = ((_w: unknown, o: { message: string }) => (g.asked.push(o.message), 1)) as unknown as typeof dialog.showMessageBoxSync;
    });
    const system = () => app.evaluate(() => (globalThis as unknown as { asked: string[] }).asked.splice(0));

    const question = page.getByRole('alertdialog');
    const button = (name: string) => page.getByRole('button', { name, exact: true });
    const shot = async (name: string) => {
      const dir = process.env.STRAND_E2E_SHOTS;
      if (!dir) return;
      mkdirSync(dir, { recursive: true });
      await page.waitForTimeout(250);
      await page.screenshot({ path: path.join(dir, `${name}.png`) });
    };
    const failed: string[] = [];
    const check = async (name: string, fn: () => Promise<string>) => {
      try {
        console.log(`ok: ${name}: ${await fn()}`);
      } catch (e) {
        failed.push(`${name}: ${e instanceof Error ? e.message.split('\n').slice(0, 3).join(' ') : String(e)}`);
        console.log(`not ok: ${failed.at(-1)}`);
        await shot(`failed-${failed.length}`);
        // A fresh page for the next check.
        await app.evaluate(({ dialog }) => void (dialog.showMessageBoxSync = (() => 0) as unknown as typeof dialog.showMessageBoxSync));
        await page.goto((await page.evaluate(() => location.origin)) + '/#/board').catch(() => undefined);
        await page.reload().catch(() => undefined);
        await app.evaluate(({ dialog }) => {
          const g = globalThis as unknown as { asked: string[] };
          g.asked = [];
          dialog.showMessageBoxSync = ((_w: unknown, o: { message: string }) => (g.asked.push(o.message), 1)) as unknown as typeof dialog.showMessageBoxSync;
        });
      }
      await page.waitForTimeout(300);
    };
    const go = async (h: string, bead?: string) => {
      await page.evaluate((x) => void (location.hash = x), h);
      if (bead) await page.locator(`section.detail[aria-label^="Bead ${bead}:"] .panelbar`).waitFor({ timeout: 20_000 });
      await page.waitForTimeout(300);
    };
    /** The question is the only one, with this title and the focus on its safe button. */
    const asked = async (title: string, safe: string) => {
      await question.waitFor({ timeout: 5_000 });
      await page.waitForTimeout(250);
      const n = await question.count();
      if (n !== 1) fail(`${n} questions`);
      const said = await question.getByRole('heading').innerText();
      if (said !== title) fail(`it asks "${said}", not "${title}"`);
      if ((await focused(page)) !== safe) fail(`the focus is on "${await focused(page)}", not "${safe}"`);
    };
    const gone = () => question.waitFor({ state: 'detached', timeout: 5_000 }).then(() => page.waitForTimeout(250));
    const kept = async (what: string, field: Locator, text: string) => {
      if ((await field.inputValue()) !== text) fail(`${what}: the text is lost`);
      if (!(await field.evaluate((e) => e === document.activeElement))) fail(`${what}: the focus is on "${await focused(page)}", not in the field`);
    };
    const LEAVE = 'Leave without saving?';
    const cdp = await page.context().newCDPSession(page);
    const mouseBack = async () => {
      for (const type of ['mousePressed', 'mouseReleased'] as const) await cdp.send('Input.dispatchMouseEvent', { type, x: 640, y: 200, button: 'back', buttons: type === 'mousePressed' ? 8 : 0, clickCount: 1 });
    };
    const comment = page.getByLabel('Comment', { exact: true });
    const draft = async () => {
      await go('#/board');
      await go(`#/board?bead=${build}`, build);
      await go(`#/board?bead=${specify}`, specify);
      await page.getByRole('tab', { name: 'Activity' }).click();
      await comment.fill('Half a thought');
    };

    await check('nothing else answers while a question is open', async () => {
      await draft();
      await button('Close the bead').click();
      await asked(LEAVE, 'Keep editing');
      await shot('leave');
      const at = await hash(page);
      const entries = () => page.evaluate(() => navigation.entries().length);
      const n = await entries();
      const MOUSE = 'the back button of a mouse';
      const still = async (what: string) => {
        await page.waitForTimeout(400);
        // A press beside the question takes the focus from its button, as beside any dialog.
        if (what !== MOUSE) await asked(LEAVE, 'Keep editing').catch((e: Error) => fail(`${what}: ${e.message}`));
        else if ((await question.count()) !== 1) fail(`${what}: ${await question.count()} questions`);
        if ((await hash(page)) !== at) fail(`${what} moved the page to ${await hash(page)}`);
        if ((await page.getByRole('dialog').count()) || (await page.getByRole('menu').count())) fail(`${what} opened something`);
      };
      for (const key of ['Control+n', 'Control+2', 'Control+Comma', 'Control+Shift+E', 'Control+b', 'Alt+f', 'Control+r', 'F6', 'Alt+ArrowLeft', 'Alt+ArrowLeft']) {
        await page.keyboard.press(key);
        await still(key);
      }
      // The macOS menu, which the system draws, sends its commands from the main process.
      for (const command of ['new-bead', 'go:epics', 'settings', 'sessions']) {
        await app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0]!.webContents.send('strand:menu', c), command);
        await still(`the menu's ${command}`);
      }
      await page.evaluate(() => history.back());
      await still('back');
      await page.evaluate(() => void (location.hash = '#/epics'));
      await still('a set address');
      await mouseBack();
      await still(MOUSE);
      if ((await entries()) !== n) fail('it added history entries');
      await page.keyboard.press('Escape');
      await gone();
      if ((await focused(page)) !== 'Close the bead') fail(`after Esc the focus is on "${await focused(page)}"`);
      if ((await comment.inputValue()) !== 'Half a thought') fail('the comment is lost');
      await comment.fill('');
      return '10 keys, 4 menu commands, back, the mouse and a set address do nothing, and Esc still answers';
    });

    await check('several moves at once ask once', async () => {
      await draft();
      await page.evaluate(() => (history.back(), history.back()));
      await asked(LEAVE, 'Keep editing');
      await page.keyboard.press('Enter');
      await gone();
      if (await question.count()) fail('it asked again');
      await kept('two times back', comment, 'Half a thought');
      if ((await hash(page)) !== `#/board?bead=${specify}`) fail(`the address is ${await hash(page)}`);
      for (let i = 0; i < 4; i++) await page.keyboard.press('Alt+ArrowLeft');
      await asked(LEAVE, 'Keep editing');
      await page.keyboard.press('Enter');
      await gone();
      await kept('Alt+Left four times', comment, 'Half a thought');
      await comment.fill('');
      return 'Enter keeps the text, and the focus is back in it';
    });

    await check('the back button of a mouse asks', async () => {
      await draft();
      await mouseBack();
      await asked(LEAVE, 'Keep editing');
      await button('Keep editing').click();
      await gone();
      // The press itself took the focus from the text.
      if ((await comment.inputValue()) !== 'Half a thought') fail('No lost the text');
      await mouseBack();
      await asked(LEAVE, 'Keep editing');
      await button('Leave').click();
      await gone();
      await until('the bead before', 5_000, async () => ((await hash(page)) === `#/board?bead=${build}` ? true : undefined));
      return 'No keeps the text, Yes goes back';
    });

    await check('a Yes whose move fails is not good for a later one', async () => {
      await draft();
      await page.evaluate(() => {
        const real = navigation.traverseTo.bind(navigation);
        let n = 0;
        // The first goes back to the draft. The second is the move that was agreed.
        navigation.traverseTo = (key: string) => {
          if (++n < 2) return real(key);
          navigation.traverseTo = real;
          const no = Promise.reject(new DOMException('gone', 'InvalidStateError'));
          no.catch(() => undefined);
          return { committed: no, finished: no };
        };
        history.back();
      });
      await asked(LEAVE, 'Keep editing');
      await button('Leave').click();
      await gone();
      if ((await hash(page)) !== `#/board?bead=${specify}` || (await comment.inputValue()) !== 'Half a thought') fail('the move did not fail');
      await page.evaluate((h) => void (location.hash = h), `#/board?bead=${build}`);
      await asked(LEAVE, 'Keep editing');
      await button('Keep editing').click();
      await gone();
      await page.evaluate(() => history.back());
      await asked(LEAVE, 'Keep editing');
      await button('Keep editing').click();
      await gone();
      if ((await comment.inputValue()) !== 'Half a thought') fail('the comment is lost');
      await comment.fill('');
      return 'the next move to that address asks again';
    });

    await check('reload and quit with a question open', async () => {
      await draft();
      await button('Close the bead').click();
      await asked(LEAVE, 'Keep editing');
      await page.evaluate(() => void setTimeout(() => location.reload(), 0));
      const first = await until('the question of a reload', 5_000, async () => ((await system())[0] ?? undefined));
      await page.waitForTimeout(300);
      await asked(LEAVE, 'Keep editing');
      await app.evaluate(({ app: a }) => void setImmediate(() => a.quit()));
      const second = await until('the question of a quit', 5_000, async () => ((await system())[0] ?? undefined));
      await page.waitForTimeout(300);
      await asked(LEAVE, 'Keep editing');
      await page.keyboard.press('Escape');
      await gone();
      if ((await comment.inputValue()) !== 'Half a thought') fail('the comment is lost');
      await comment.fill('');
      if ((await api(page, '/api/board')).status !== 200) fail('after a refused quit the page has no server');
      return `the system asks "${first}" and "${second}"; No leaves the question as it was`;
    });

    await check('the bead is deleted elsewhere while it is asked', async () => {
      const made = JSON.parse((await api(page, '/api/beads', { method: 'POST', body: { title: 'Short lived', type: 'task', priority: 3, parent: id('epic') } })).text) as { id: string };
      await go(`#/board?bead=${made.id}`, made.id);
      await page.getByRole('tab', { name: 'Activity' }).click();
      await comment.fill('Half a thought');
      await button('Close the bead').click();
      await asked(LEAVE, 'Keep editing');
      const r = await api(page, `/api/beads/${made.id}`, { method: 'DELETE' });
      if (r.status >= 300) fail(`the delete answered ${r.status}: ${r.text}`);
      await page.evaluate(() => void dispatchEvent(new Event('strand:changed')));
      await page.waitForTimeout(1_500);
      await asked(LEAVE, 'Keep editing');
      await page.keyboard.press('Escape');
      await gone();
      if ((await comment.inputValue()) !== 'Half a thought') fail('the comment is lost: it can no longer be copied');
      await button('Close the bead').click();
      await asked(LEAVE, 'Keep editing');
      await button('Leave').click();
      await gone();
      await page.locator('.pagecol > .detail').waitFor({ state: 'detached', timeout: 5_000 });
      return 'the question stays, No keeps the text to copy, Yes closes the bead';
    });

    await check('every form with typed text asks', async () => {
      const back = async (what: string, field: Locator, text: string) => {
        await field.fill(text);
        await page.keyboard.press('Alt+ArrowLeft');
        await asked(LEAVE, 'Keep editing').catch((e: Error) => fail(`${what}: ${e.message.split('\n')[0]}`));
        await page.keyboard.press('Escape');
        await gone();
        await kept(what, field, text);
        await field.fill('');
      };
      await go(`#/board?bead=${build}`, build);
      await go(`#/board?bead=${specify}`, specify);
      await button('Actions').click();
      await page.getByRole('menuitem', { name: /^Close as/ }).click();
      await back('Close as', page.getByLabel('Reason', { exact: true }), 'Because');
      await button('Cancel').click();
      await button('Relations').click();
      await back('Relations', page.getByLabel('Bead id', { exact: true }), 'demo-1');
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'detached' });
      await page.getByRole('tab', { name: 'Criteria' }).click();
      await button('Request changes').click();
      await back('Request changes', page.getByLabel('Change request note'), 'Split it');
      await button('Edit').click();
      const title = page.locator('#eb-title');
      const was = await title.inputValue();
      await title.fill('Changed');
      await page.keyboard.press('Alt+ArrowLeft');
      await asked(LEAVE, 'Keep editing');
      await page.keyboard.press('Escape');
      await gone();
      await kept('Edit', title, 'Changed');
      await title.fill(was);
      await button('Cancel').click();
      await title.waitFor({ state: 'detached' });
      await go('#/board');
      await go('#/milestones');
      await back('New milestone', page.locator('#nm-title'), 'MVP 2');
      await go('#/settings');
      const setting = page.locator('form input[type="text"]:not(:disabled)').first();
      const old = await setting.inputValue();
      await setting.fill(`${old}x`);
      await page.keyboard.press('Control+1');
      await asked(LEAVE, 'Keep editing');
      await page.keyboard.press('Escape');
      await gone();
      if ((await setting.inputValue()) !== `${old}x`) fail('Settings: the text is lost');
      await setting.fill(old);
      // New bead stays over a page change. A reload would lose it.
      await button('+ New bead').click();
      await page.locator('#nb-title').fill('Typed');
      await page.evaluate(() => void setTimeout(() => location.reload(), 0));
      await until('the question of a reload over New bead', 5_000, async () => ((await system())[0] ?? undefined));
      await kept('New bead', page.locator('#nb-title'), 'Typed');
      await page.keyboard.press('Escape');
      await asked('Discard your changes?', 'Keep editing');
      await button('Discard').click();
      await page.locator('#nb-title').waitFor({ state: 'detached' });
      return 'Close as, Relations, Request changes, Edit, New milestone, Settings and New bead';
    });

    await check('a long form keeps its buttons in view', async () => {
      const seen: string[] = [];
      for (const size of [WIDE, NARROW]) {
        await page.setViewportSize(size);
        await go(`#/board?bead=${specify}`, specify);
        for (const [open, primary] of [['+ New bead', 'Create'], ['Edit', 'Save']] as const) {
          if (open === 'Edit') await page.getByRole('tab', { name: 'Story' }).click();
          await button(open).click();
          await page.waitForTimeout(400);
          const body = page.locator('[data-form-body]');
          for (const end of [0, 1]) {
            await body.evaluate((e, to) => void (e.scrollTop = to ? e.scrollHeight : 0), end);
            for (const name of [primary, 'Cancel', 'Close']) {
              const at = await page.getByRole('dialog').getByRole('button', { name, exact: true }).evaluate((e) => {
                const r = e.getBoundingClientRect();
                const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
                return { hit: hit === e || e.contains(hit), bottom: r.bottom, high: innerHeight };
              });
              if (!at.hit || at.bottom > at.high) fail(`${open} at ${size.width}: ${name} cannot be pressed (${JSON.stringify(at)})`);
            }
            await shot(`${open === 'Edit' ? 'edit' : 'new'}-${size.width}-${end ? 'end' : 'top'}`);
          }
          seen.push(`${open} at ${size.width}`);
          await page.keyboard.press('Escape');
          await page.getByRole('dialog').waitFor({ state: 'detached' });
        }
      }
      await page.setViewportSize(WIDE);
      return seen.join(', ');
    });

    await check('the focused field is always in view', async () => {
      /** What is wrong with where the focus is: out of the part that scrolls, or under something. */
      const hidden = () =>
        page.evaluate(() => {
          const e = document.activeElement as HTMLElement;
          const name = e.id || e.getAttribute('aria-label') || e.innerText?.trim() || e.tagName;
          if (!e.closest('[role="dialog"]')) return `${name} is not in the dialog`;
          const r = e.getBoundingClientRect();
          for (let p = e.parentElement; p && p !== document.body; p = p.parentElement) {
            const c = p.getBoundingClientRect();
            if (getComputedStyle(p).overflowY === 'auto' && p.scrollHeight > p.clientHeight && (r.top < c.top - 1 || r.bottom > c.bottom + 1)) return `${name} is at ${Math.round(r.top)} to ${Math.round(r.bottom)}, and its scroller at ${Math.round(c.top)} to ${Math.round(c.bottom)}`;
          }
          const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
          return hit && (e === hit || e.contains(hit) || hit.contains(e)) ? '' : `${name} is under something`;
        });
      let stops = 0;
      const walk = async (what: string) => {
        for (const key of ['Tab', 'Shift+Tab']) {
          const n = await page.evaluate(() => document.querySelectorAll('[role="dialog"] :is(button, input, select, textarea, [tabindex="0"])').length);
          for (let i = 0; i < Math.min(n + 3, 45); i++) {
            await page.keyboard.press(key);
            await page.waitForTimeout(30);
            const bad = await hidden();
            if (bad) fail(`${what}, ${key} ${i + 1}: ${bad}`);
            stops++;
          }
        }
      };
      const leave = async () => {
        await page.keyboard.press('Escape');
        await page.waitForTimeout(250);
        if (await question.count()) await button('Discard').click();
        await page.locator('[data-slot="dialog-content"], [data-slot="sheet-content"]').waitFor({ state: 'detached', timeout: 5_000 });
        await page.waitForTimeout(150);
      };
      const wrong: string[] = [];
      const part = async (fn: () => Promise<void>) => {
        await fn().catch((e: Error) => void wrong.push(e.message.split('\n')[0]!));
        await leave();
      };
      for (const size of [WIDE, NARROW, SHORT]) {
        const at = `${size.width}x${size.height}`;
        await page.setViewportSize(size);
        await go('#/board');
        await go(`#/board?bead=${specify}`, specify);
        const bad = async (what: string, field: string, primary: string) => {
          await page.locator('[data-form-body]').evaluate((e) => void (e.scrollTop = e.scrollHeight));
          await page.getByRole('dialog').getByRole('button', { name: primary, exact: true }).click();
          await page.waitForTimeout(200);
          if ((await page.evaluate(() => document.activeElement!.id)) !== field) fail(`${what}: the focus is on "${await focused(page)}", not on the bad field`);
          const why = await hidden();
          if (why) fail(`${what}: ${why}`);
          const err = await page.locator(`#${field}-err`).evaluate((e) => {
            const [r, b] = [e.getBoundingClientRect(), e.closest('[data-form-body]')!.getBoundingClientRect()];
            return r.top >= b.top - 1 && r.bottom <= b.bottom + 1;
          });
          if (!err) fail(`${what}: the error is out of view`);
        };
        await button('+ New bead').click();
        await part(() => walk(`New bead at ${at}`));
        await button('+ New bead').click();
        await part(() => bad(`New bead with no title at ${at}`, 'nb-title', 'Create'));
        await page.getByRole('tab', { name: 'Story' }).click();
        await button('Edit').click();
        await part(() => walk(`Edit at ${at}`));
        await button('Edit').click();
        await page.locator('#eb-title').fill('');
        await part(() => bad(`Edit with no title at ${at}`, 'eb-title', 'Save'));
        await button('Relations').click();
        await part(() => walk(`Relations at ${at}`));
      }
      await go('#/milestones');
      if (!(await page.getByRole('button', { name: /^Add beads/ }).count())) {
        await page.setViewportSize(WIDE);
        await page.locator('#nm-title').fill('MVP 3');
        await button('Create milestone').click();
        await page.getByRole('button', { name: /^Add beads/ }).first().waitFor({ timeout: 10_000 });
      }
      for (const size of [WIDE, SHORT]) {
        await page.setViewportSize(size);
        await page.getByRole('button', { name: /^Add beads/ }).first().click();
        await page.waitForTimeout(1_000);
        await part(() => walk(`Add beads at ${size.width}x${size.height}`));
      }
      await page.setViewportSize(WIDE);
      if (wrong.length) fail(wrong.join('; '));
      return `${stops} stops of Tab and Shift+Tab in New bead, Edit, Relations and Add beads; a bad field gets the focus, with its error`;
    });

    await check('the first answer counts', async () => {
      await draft();
      for (const gap of [0, 30, 80]) {
        await button('Close the bead').click();
        await asked(LEAVE, 'Keep editing');
        await page.evaluate((ms) => {
          const at = (slot: string) => document.querySelector<HTMLElement>(`[data-slot="alert-dialog-${slot}"]`)!;
          const yes = at('action');
          at('cancel').click();
          setTimeout(() => yes.click(), ms);
        }, gap);
        await gone();
        if ((await comment.inputValue({ timeout: 1_000 }).catch(() => 'lost')) !== 'Half a thought') fail(`Leave ${gap} ms after Keep editing lost the text`);
      }
      await comment.fill('');
      return 'Leave while the question fades out does nothing';
    });

    await check('Relations asks when it is closed, and then forgets the text', async () => {
      await go(`#/board?bead=${specify}`, specify);
      const target = page.getByLabel('Bead id', { exact: true });
      await button('Relations').click();
      await target.fill('demo-1');
      await page.keyboard.press('Escape');
      await asked('Discard your changes?', 'Keep editing');
      await page.keyboard.press('Enter');
      await gone();
      await kept('Relations', target, 'demo-1');
      await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
      await asked('Discard your changes?', 'Keep editing');
      await button('Discard').click();
      // Roles do not find the dialog while the question is over it, so wait for the element itself.
      await page.locator('[data-slot="dialog-content"]').waitFor({ state: 'detached', timeout: 5_000 });
      await until('the focus on the Relations button', 3_000, async () => ((await focused(page)) === 'Relations' ? true : undefined));
      await button('Relations').click();
      if ((await target.inputValue()) !== '') fail('the text is still there');
      await page.keyboard.press('Escape');
      await page.getByRole('dialog').waitFor({ state: 'detached', timeout: 5_000 });
      await button('Close the bead').click();
      await page.locator('.pagecol > .detail').waitFor({ state: 'detached', timeout: 5_000 });
      return 'No keeps it, Yes forgets it, and closing the bead then asks nothing';
    });

    await check('a bead made over a comment asks, and No has the focus back', async () => {
      await draft();
      for (const key of [false, true]) {
        if (key) {
          await comment.focus();
          await page.keyboard.press('Control+n');
        } else await button('+ New bead').click();
        await page.locator('#nb-title').fill(`Made over a comment ${key}`);
        await page.locator('#nb-parent').selectOption(id('epic'));
        await page.locator('#nb-title').press('Enter');
        await question.waitFor({ timeout: 15_000 });
        await asked(LEAVE, 'Keep editing');
        await page.keyboard.press('Enter');
        await gone();
        if ((await focused(page)) !== '+ New bead') fail(`the focus is on "${(await focused(page))?.slice(0, 30)}"`);
        if ((await comment.inputValue()) !== 'Half a thought') fail('the comment is lost');
      }
      await comment.fill('');
      return 'the focus is on New bead, and the comment is there';
    });

    await check('a second quit while the system asks does not go round a No', async () => {
      await draft();
      await app.evaluate(({ app: a, dialog }) => {
        const g = globalThis as unknown as { asked: string[] };
        const was = dialog.showMessageBoxSync;
        dialog.showMessageBoxSync = ((_w: unknown, o: { message: string }) => {
          g.asked.push(o.message);
          dialog.showMessageBoxSync = was;
          // One while it is open, and one that waited behind it and runs right after the answer.
          a.quit();
          process.nextTick(() => a.quit());
          setImmediate(() => a.quit());
          return 1;
        }) as unknown as typeof dialog.showMessageBoxSync;
        setImmediate(() => a.quit());
      });
      await until('the question of a quit', 5_000, async () => ((await system())[0] ?? undefined));
      await page.waitForTimeout(800);
      const more = await system();
      if (more.length) fail(`it asked again: ${more.join(', ')}`);
      if ((await comment.inputValue()) !== 'Half a thought') fail('the comment is lost');
      await comment.fill('');
      return 'the window and the text stay';
    });

    await check('the edge of a question shows in a contrast theme of Windows', async () => {
      await draft();
      await button('Close the bead').click();
      await asked(LEAVE, 'Keep editing');
      const width = () => question.evaluate((e) => getComputedStyle(e).borderTopWidth);
      if ((await width()) !== '0px') fail('it has a border in the app\'s own themes too');
      await page.emulateMedia({ forcedColors: 'active' });
      const forced = await width();
      await shot('forced-colours');
      await page.emulateMedia({ forcedColors: 'none' });
      if (forced === '0px') fail('it has none');
      await page.keyboard.press('Escape');
      await gone();
      await comment.fill('');
      return `${forced} border`;
    });

    await check('the red button can be read', async () => {
      await draft();
      await button('Close the bead').click();
      await asked(LEAVE, 'Keep editing');
      const got: string[] = [];
      for (const theme of ['light', 'dark', 'dark contrast']) {
        await page.evaluate((t) => void (document.documentElement.className = t), theme);
        for (const hover of [false, true]) {
          await (hover ? button('Leave').hover() : page.mouse.move(5, 795));
          await page.waitForTimeout(300);
          const ratio = await button('Leave').evaluate((el) => {
            const c = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
            const layers: string[] = [];
            for (let e: Element | null = el; e; e = e.parentElement) layers.unshift(getComputedStyle(e).backgroundColor);
            const light = (paint: string[]) => {
              for (const p of paint) (c.fillStyle = p), c.fillRect(0, 0, 1, 1);
              const [r, g, b] = [...c.getImageData(0, 0, 1, 1).data].map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
              return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
            };
            const [under, text] = [light(layers), light([getComputedStyle(el).color])];
            return (Math.max(under, text) + 0.05) / (Math.min(under, text) + 0.05);
          });
          got.push(`${theme}${hover ? ', mouse on it' : ''} ${ratio.toFixed(2)}`);
          if (ratio < 4.5) fail(`${got.at(-1)} is under 4.5`);
        }
        await shot(`leave-${theme.split(' ').at(-1)}`);
      }
      await page.evaluate(() => void (document.documentElement.className = 'light'));
      await page.keyboard.press('Escape');
      await gone();
      await comment.fill('');
      return got.join(', ');
    });

    await check('End host asks again when a session has started meanwhile', async () => {
      await go('#/board');
      const start = async (bead: string) => {
        const r = await api(page, `/api/beads/${bead}/session`, { method: 'POST', body: { mode: 'work' } });
        if (r.status !== 201) fail(`the session on ${bead} answered ${r.status}: ${r.text}`);
      };
      await start(build);
      await page.evaluate(() => void dispatchEvent(new Event('strand:changed')));
      await page.getByRole('button', { name: 'Sessions (1)' }).click();
      const end = page.getByRole('menuitem', { name: 'End host' });
      await end.click();
      await asked('End 1 session?', 'Cancel');
      await start(verify);
      await button('End host').click();
      await question.getByText('End 2 sessions?').waitFor({ timeout: 5_000 });
      await asked('End 2 sessions?', 'Cancel');
      await page.keyboard.press('Enter');
      await gone();
      const left = (JSON.parse((await api(page, '/api/terminals')).text) as { terminals: { exited?: unknown }[] }).terminals.filter((t) => !t.exited).length;
      if (left !== 2) fail(`${left} sessions are left`);
      await page.keyboard.press('Escape');
      return 'first "End 1 session?", then "End 2 sessions?"; Enter on the second ends nothing';
    });

    if (broke.length) failed.push(`errors on the page: ${broke.join(' | ')}`);
    if (failed.length) fail(`${failed.length} failed:\n${failed.join('\n')}`);
    // Yes to the system's question: the app ends, with the text.
    await draft();
    await app.evaluate(({ dialog }) => void (dialog.showMessageBoxSync = (() => 0) as unknown as typeof dialog.showMessageBoxSync));
    await quitApp(app);
    console.log('ok: a quit with unsaved text ends after a Yes');
    launched = undefined;
    ok = true;
  } catch (e) {
    await launched?.page.screenshot({ path: path.join(s.box, 'failure.png') }).catch(() => undefined);
    throw e;
  } finally {
    if (launched) await quitApp(launched.app, 5_000).catch(() => launched?.app.process().kill('SIGKILL'));
    await stopHost(s);
    if (ok) rmSync(s.box, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else console.error(`sandbox kept for inspection: ${s.box}`);
  }
  console.log('PASS: a question is answered before anything else, and nothing typed is lost unasked');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
