/**
 * End-to-end check: sessions outlive the desktop app, and a reopened app lists them and replays their scrollback
 * (RFC 0005 section 2, ADR 0034).
 *
 *   node scripts/e2e/reattach.ts    (with dist/ui already built)
 *
 * Seeds the demo workspace in a sandbox, launches the app from this checkout through Playwright's Electron launcher,
 * and starts a session on the bead in Build through the cockpit API. The session's claude is a stand-in that prints
 * a marker and sleeps. It quits the app, checks the session host and the stand-in still run, and opens the app again
 * on the same sandbox: GET /api/terminals must list the session, live, and the terminal WebSocket must replay the
 * marker from the host's scrollback. Last it ends the host, quits the app and checks that no process it started (the
 * app, the host, `strand work`, the stand-in) is left. Runs on Linux, macOS and Windows; needs a display, bd on PATH
 * and git. The sandbox is removed on a pass and kept for inspection on a failure.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Page } from 'playwright-core';
import { readHostFile } from '../../src/host/hostfile.ts';
import { readJournal } from '../../src/host/journal.ts';
import { findHost } from '../../src/host/launch.ts';
import { hostDir, hostFile, journalFile } from '../../src/host/paths.ts';
import { ROOT, api, fail, launchApp, quitApp, run, sandbox, seedBuildBead, until, withTimeout, type Launched, type Sandbox } from './sandbox.ts';

const win = process.platform === 'win32';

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
 * A stand-in claude: answers --version, else writes its pid to `pidFile`, prints `marker` and sleeps. A Node script
 * behind a `.cmd` on Windows and a shell script elsewhere, so the session's `strand work` can spawn it.
 */
function standIn(s: Sandbox, marker: string, pidFile: string): string {
  const script = path.join(s.box, 'stand-in.mjs');
  writeFileSync(
    script,
    [
      "import { writeFileSync } from 'node:fs';",
      "if (process.argv.includes('--version')) { console.log('2.0.0 (Claude Code)'); process.exit(0); }",
      `writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      `console.log(${JSON.stringify(marker)});`,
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

type Terminal = { id: string; beadId: string; exited?: unknown };

async function terminals(page: Page): Promise<Terminal[]> {
  const r = await api(page, '/api/terminals');
  if (r.status !== 200) fail(`GET /api/terminals answered ${r.status}: ${r.text}`);
  return (JSON.parse(r.text) as { terminals: Terminal[] }).terminals;
}

/** Open the terminal's WebSocket from inside the window and return the text it has received after `ms`, or once it holds `want`. */
async function replay(page: Page, id: string, want: string, ms: number): Promise<string> {
  return page.evaluate(
    ({ id, want, ms }) =>
      new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://${location.host}/api/terminals/${id}/io`);
        ws.binaryType = 'arraybuffer';
        const dec = new TextDecoder();
        let text = '';
        const done = () => {
          clearTimeout(timer);
          ws.close();
          resolve(text);
        };
        const timer = setTimeout(done, ms);
        ws.onmessage = (e) => {
          text += typeof e.data === 'string' ? `\n[text] ${e.data}\n` : dec.decode(e.data as ArrayBuffer, { stream: true });
          if (text.includes(want)) done();
        };
        ws.onclose = (e) => {
          text += `\n[closed ${e.code} ${e.reason}]`;
          done();
        };
      }),
    { id, want, ms },
  );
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
  const marker = `REATTACH-MARKER-${randomBytes(6).toString('hex')}`;
  const pidFile = path.join(s.box, 'stand-in.pid');
  s.env.STRAND_CLAUDE_PATH = standIn(s, marker, pidFile);
  // The checkout's app sets STRAND_DEV=1, so its host lives in the config's dev folder.
  const devEnv = { ...s.env, STRAND_DEV: '1' };
  const dir = hostDir(s.configDir, devEnv);
  const appDir = ROOT.replace(/[\\/]+$/, '');
  const pids = new Map<string, number>();
  let launched: Launched | undefined;
  let passed = false;
  try {
    const build = await seedBuildBead(s);
    console.log(`seeded ${s.ws}; the bead in Build is ${build}`);

    launched = await launchApp(electron, s.env, [appDir]);
    pids.set('first app', launched.app.process().pid!);
    const started = await api(launched.page, `/api/beads/${build}/session`, { method: 'POST', body: { mode: 'work' } });
    if (started.status !== 201) fail(`the session start answered ${started.status}: ${started.text}`);
    const { terminal } = JSON.parse(started.text) as { terminal: Terminal };
    ok(`a session started on ${build}: terminal ${terminal.id}`);
    const standInPid = await until('the stand-in claude to start', 60_000, () => (existsSync(pidFile) ? Number(readFileSync(pidFile, 'utf8')) || undefined : undefined));
    const host = readHostFile(hostFile(dir)) ?? fail(`no host.json in ${dir}`);
    pids.set('host', host.pid);
    pids.set('stand-in claude', standInPid);
    for (const e of readJournal(journalFile(dir))) pids.set(`session ${e.sessionId} (strand work)`, e.pid);
    const first = await replay(launched.page, terminal.id, marker, 30_000);
    if (!first.includes(marker)) fail(`the first app's pane never showed the marker; it got:\n${first}`);
    ok('the first app shows the marker');

    await quitApp(launched.app);
    launched = undefined;
    if (!alive(host.pid)) fail('the session host exited with the app');
    if (!alive(standInPid)) fail('the session exited with the app');
    ok(`after quit the host (pid ${host.pid}) and the session (stand-in pid ${standInPid}) still run`);

    launched = await launchApp(electron, s.env, [appDir]);
    pids.set('second app', launched.app.process().pid!);
    const listed = await terminals(launched.page);
    const again = listed.find((t) => t.id === terminal.id) ?? fail(`the reopened app does not list ${terminal.id}: ${JSON.stringify(listed)}`);
    if (again.exited !== undefined) fail(`the reopened app lists ${terminal.id} as exited: ${JSON.stringify(again)}`);
    ok(`the reopened app lists the live session ${terminal.id} for ${again.beadId}`);
    const text = await replay(launched.page, terminal.id, marker, 30_000);
    if (!text.includes(marker)) fail(`the reopened app's WebSocket did not replay the marker; it got:\n${text}`);
    ok('the reopened app replays the scrollback over the terminal WebSocket (the marker)');
    const state = await api(launched.page, '/api/host');
    if (!/"running":true/.test(state.text)) fail(`GET /api/host: ${state.text}`);
    if (readHostFile(hostFile(dir))?.pid !== host.pid) fail('a second host was started');
    ok('the same host serves the reopened app');

    // End the host as End host does: it stops every session and exits.
    const c = (await withTimeout(findHost(s.configDir, devEnv))) ?? fail('the host does not answer');
    const end = await withTimeout(c.request('end'));
    c.close();
    if (!end.ok) fail(`end: ${JSON.stringify(end)}`);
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
    // Whatever is still up after a failure: the host first, then each session's tree, then the apps.
    for (const pid of pids.values()) await killTree(pid);
    const left = [...pids].filter(([, pid]) => alive(pid));
    if (left.length > 0) console.error(`still running: ${left.map(([w, p]) => `${w} ${p}`).join(', ')}`);
    if (passed) rmSync(s.box, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else console.error(`sandbox kept for inspection: ${s.box}`);
  }
  console.log('PASS: a session outlives the app, and the reopened app lists it and replays its scrollback');
}

// Exits either way: Playwright's connection can keep Node running after the app has quit.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  },
);
