/**
 * End-to-end check: End host in the Sessions menu (RFC 0005 section 6, ADR 0034).
 *
 *   node scripts/e2e/end-host.ts    (with dist/ui already built)
 *
 * Seeds the demo workspace in a sandbox, launches the app from this checkout through Playwright's Electron launcher
 * and starts two sessions through the cockpit API. Each session's claude is a stand-in that records its pid and
 * arguments and sleeps. It opens the Sessions menu, which must read "Session host: 2 running", chooses End host,
 * checks the confirm's text and accepts it. The host must exit within 15 s and remove host.json, each session must
 * end, and no process whose command line names the sandbox config folder (the host's) or a session id may be left.
 * Last it quits the app and checks that nothing it started still runs. Runs on Linux, macOS and Windows; needs a
 * display, bd on PATH and git. The sandbox is removed on a pass and kept for inspection on a failure.
 */
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { readHostFile } from '../../src/host/hostfile.ts';
import { readJournal } from '../../src/host/journal.ts';
import { hostDir, hostFile, journalFile } from '../../src/host/paths.ts';
import { processesNaming } from '../../test/fixtures/processes.ts';
import { ROOT, answerQuestions, api, fail, launchApp, quitApp, run, sandbox, until, type Launched, type Sandbox } from './sandbox.ts';

const win = process.platform === 'win32';
const WANT_PROMPT = 'End 2 sessions? Each session is asked to stop. What still runs after 10 seconds is ended by force.';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Kill a process and its children; on Windows with taskkill, which ends the tree. */
async function killTree(pid: number): Promise<void> {
  if (!alive(pid)) return;
  if (win) await run('taskkill', ['/PID', String(pid), '/T', '/F'], process.env).catch(() => undefined);
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Gone meanwhile.
    }
  }
}

/**
 * A stand-in claude: answers --version, else writes a file named by its pid into `pids` and sleeps. A Node script
 * behind a `.cmd` on Windows and a shell script elsewhere, so the session's `strand work` can spawn it.
 */
function standIn(s: Sandbox, pids: string): string {
  const script = path.join(s.box, 'stand-in.mjs');
  writeFileSync(
    script,
    [
      "import { writeFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "if (process.argv.includes('--version')) { console.log('2.0.0 (Claude Code)'); process.exit(0); }",
      `writeFileSync(join(${JSON.stringify(pids)}, String(process.pid)), process.argv.slice(2).join(' '));`,
      "console.log('END-HOST-STAND-IN READY');",
      'setInterval(() => {}, 60_000);',
      '',
    ].join('\n'),
  );
  if (win) {
    const cmd = path.join(s.box, 'claude.cmd');
    writeFileSync(cmd, `@"${process.execPath}" "${script}" %*\r\n`);
    return cmd;
  }
  const sh = path.join(s.box, 'claude');
  writeFileSync(sh, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
  chmodSync(sh, 0o755);
  return sh;
}

function ok(what: string): void {
  console.log(`ok: ${what}`);
}

async function main(): Promise<void> {
  const electron = createRequire(import.meta.url)('electron') as unknown as string;
  const s = sandbox();
  // Windows keeps per-user data under these: they go into the sandbox too. USERPROFILE stays: with it moved,
  // Playwright's Electron launch never connects.
  if (win) Object.assign(s.env, { APPDATA: path.join(s.home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(s.home, 'AppData', 'Local') });
  const pidDir = path.join(s.box, 'stand-ins');
  mkdirSync(pidDir);
  s.env.STRAND_CLAUDE_PATH = standIn(s, pidDir);
  // The checkout's app sets STRAND_DEV=1, so its host lives in the config's dev folder.
  const dir = hostDir(s.configDir, { ...s.env, STRAND_DEV: '1' });
  const appDir = ROOT.replace(/[\\/]+$/, '');
  const pids = new Map<string, number>();
  let launched: Launched | undefined;
  let passed = false;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), s.ws], s.env);
    const ids = Object.fromEntries([...(/^Beads: (.*)$/m.exec(seeded)?.[1] ?? fail(`no ids in the seed output:\n${seeded}`)).matchAll(/(\w+)=(\S+)/g)].map((m) => [m[1], m[2]]));
    const beads = [ids.build ?? fail('no bead in Build'), ids.verify ?? fail('no bead in Verify')];
    console.log(`seeded ${s.ws}; sessions on ${beads.join(' and ')}`);

    launched = await launchApp(electron, s.env, [appDir]);
    const { page } = launched;
    pids.set('app', launched.app.process().pid!);
    for (const bead of beads) {
      const r = await api(page, `/api/beads/${bead}/session`, { method: 'POST', body: { mode: 'work' } });
      if (r.status !== 201) fail(`the session start on ${bead} answered ${r.status}: ${r.text}`);
    }
    await until('both stand-in claudes to start', 60_000, () => (readdirSync(pidDir).length >= 2 ? true : undefined));
    for (const f of readdirSync(pidDir)) pids.set(`stand-in claude ${f}`, Number(f));
    const host = readHostFile(hostFile(dir)) ?? fail(`no host.json in ${dir}`);
    pids.set('host', host.pid);
    const sessionIds = readJournal(journalFile(dir)).map((e) => {
      pids.set(`session ${e.sessionId} (strand work)`, e.pid);
      return e.sessionId;
    });
    if (sessionIds.length !== 2) fail(`the journal holds ${sessionIds.length} sessions`);
    ok(`two sessions started: ${sessionIds.join(', ')}`);

    // The Sessions menu says how many the host runs. The header's list refreshes on a timer: wait for its count.
    const button = page.getByRole('button', { name: 'Sessions (2)' });
    await button.waitFor({ timeout: 30_000 });
    await button.click();
    const menu = page.getByRole('menu', { name: 'Sessions' });
    await menu.getByText('Session host: 2 running', { exact: true }).waitFor({ timeout: 15_000 });
    ok('the Sessions menu reads "Session host: 2 running"');

    let prompt: string | undefined;
    answerQuestions(page, () => true, (words) => (prompt = words));
    const asked = Date.now();
    await menu.getByRole('menuitem', { name: 'End session host' }).click();
    await until('the End host confirm', 10_000, () => prompt);
    if (prompt !== WANT_PROMPT) fail(`the confirm reads "${prompt}", not "${WANT_PROMPT}"`);
    ok(`End host confirms: "${prompt}"`);

    await until('the host to exit', 20_000, () => (alive(host.pid) ? undefined : true));
    const took = Date.now() - asked;
    if (took > 15_000) fail(`the host took ${took} ms to exit`);
    if (existsSync(hostFile(dir))) fail('host.json is still there');
    ok(`the host (pid ${host.pid}) exited ${took} ms after End host and removed host.json`);
    for (const [what, pid] of pids) if (what !== 'app') await until(`${what} (pid ${pid}) to exit`, 15_000, () => (alive(pid) ? undefined : true));
    let left: string[] = [];
    await until('no process to name the host or a session', 15_000, async () =>
      (left = await processesNaming([...sessionIds, s.configDir])).length === 0 ? true : undefined,
    ).catch(() => fail(`still running:\n${left.join('\n')}`));
    ok('no process names the sandbox config folder (the host) or a session id');

    // End host keeps the menu open, so its outcome shows there.
    await until('the open Sessions menu to show no host', 30_000, async () =>
      (await menu.getByText(/^Session host:/).count()) === 0 && (await menu.getByRole('menuitem', { name: 'End session host' }).count()) === 0 ? true : undefined,
    );
    // The open menu hides the rest of the page from the accessibility tree: the button is found by its class.
    await until('the header to count no session', 30_000, async () =>
      (await page.locator('button.sessbtn').getAttribute('aria-label')) === 'Sessions' ? true : undefined,
    );
    ok('the Sessions menu shows no host and no End host, and the header counts no session');

    await quitApp(launched.app);
    launched = undefined;
    for (const [what, pid] of pids) await until(`${what} (pid ${pid}) to exit`, 20_000, () => (alive(pid) ? undefined : true));
    ok(`nothing left running: ${[...pids].map(([w, p]) => `${w} ${p}`).join(', ')}`);
    passed = true;
  } catch (e) {
    await launched?.page.screenshot({ path: path.join(s.box, 'failure.png') }).catch(() => undefined);
    throw e;
  } finally {
    if (launched) await quitApp(launched.app).catch(() => launched?.app.process().kill('SIGKILL'));
    // Whatever is still up after a failure: the host first, then each session's tree, then the app.
    for (const pid of pids.values()) await killTree(pid);
    const left = [...pids].filter(([, pid]) => alive(pid));
    if (left.length > 0) console.error(`still running: ${left.map(([w, p]) => `${w} ${p}`).join(', ')}`);
    if (passed) rmSync(s.box, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else console.error(`sandbox kept for inspection: ${s.box}`);
  }
  console.log('PASS: the Sessions menu counts the sessions, and End host ends them and the host with nothing left');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
