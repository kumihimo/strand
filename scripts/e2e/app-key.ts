/**
 * End-to-end check (Linux): the desktop app's cockpit key stays in its memory (ADR 0036).
 *
 *   node scripts/e2e/app-key.ts [release/linux-unpacked/strand]
 *
 * Launches the packaged app in a sandbox through Playwright, starts a session so the session host, strand work and
 * a stand-in claude run too, and reads the key from the window's cookie. It then reads every /proc/<pid>/cmdline
 * it can, and every file under the sandbox (home, strand config and the Electron profile), and fails if the key is
 * in any of them. Other 64-hex values it finds are listed: the session host's own key lives in the user-only
 * host.json by design (ADR 0035). Last, it quits the app and checks that nothing listens on the cockpit's port.
 * Needs a display, bd on PATH and git.
 */
import { connect } from 'node:net';
import { existsSync, lstatSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { userInfo } from 'node:os';
import path from 'node:path';
import { connectHost } from '../../src/host/client.ts';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostFile, pipePath } from '../../src/host/paths.ts';
import { ROOT, api, fail, launchApp, quitApp, sandbox, seedBuildBead, until } from './sandbox.ts';

const HEX64 = /[0-9a-f]{64}/gi;

/** Every pid's command line this user can read, NUL separators turned to spaces. */
function cmdlines(): Map<number, string> {
  const out = new Map<number, string>();
  for (const e of readdirSync('/proc')) {
    if (!/^\d+$/.test(e)) continue;
    try {
      out.set(Number(e), readFileSync(`/proc/${e}/cmdline`).toString('utf8').replace(/\0/g, ' '));
    } catch {
      // gone, or not ours
    }
  }
  return out;
}

/** Every regular file under dir (no symlinks followed), up to 64 MB each. */
function* filesUnder(dir: string): Generator<string> {
  if (!existsSync(dir)) return;
  for (const e of readdirSync(dir)) {
    const p = path.join(dir, e);
    const st = lstatSync(p);
    if (st.isDirectory()) yield* filesUnder(p);
    else if (st.isFile() && st.size <= 64 * 1024 * 1024) yield p;
  }
}

/** At most 10 s for a cleanup step, so a stuck one never hangs the check. */
function withTimeout<T>(p: Promise<T>, ms = 10_000): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error('timed out')), ms).unref())]);
}

function portRefused(port: number): Promise<boolean> {
  return new Promise((done) => {
    const s = connect({ host: '127.0.0.1', port });
    s.once('connect', () => {
      s.destroy();
      done(false);
    });
    s.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'ECONNREFUSED'));
  });
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  const exe = path.resolve(process.argv[2] ?? path.join(ROOT, 'release', 'linux-unpacked', 'strand'));
  if (!existsSync(exe)) fail(`no app at ${exe}: run npm run package`);
  const s = sandbox();
  let ok = false;
  let hostPid: number | undefined;
  let launched: Awaited<ReturnType<typeof launchApp>> | undefined;
  try {
    const bead = await seedBuildBead(s);
    launched = await launchApp(exe, s.env);
    const { app, page, port } = launched;
    console.log(`app up: cockpit on 127.0.0.1:${port}`);
    const key = await app.evaluate(async ({ session }) => (await session.fromPartition('strand').cookies.get({ name: 'strand_key' }))[0]?.value);
    if (!key || !/^[0-9a-f]{64}$/.test(key)) fail(`the window has no strand_key cookie: ${String(key)}`);
    if (page.url().includes(key)) fail('the key is in the window URL');

    const r = await api(page, `/api/beads/${bead}/session`, { method: 'POST', body: { mode: 'work' } });
    if (r.status !== 201) fail(`session start answered ${r.status}: ${r.text}`);
    await until('the stand-in claude', 30_000, () => (existsSync(s.marker) && readFileSync(s.marker, 'utf8').trim().split('\n').length > 2 ? true : undefined));
    hostPid = readHostFile(hostFile(s.configDir))?.pid ?? fail('no host.json after the session started');
    console.log(`session running; host pid ${hostPid}`);

    const procs = cmdlines();
    const onCmdline = [...procs].filter(([, c]) => c.includes(key)).map(([p, c]) => `${p}: ${c.slice(0, 200)}`);
    if (onCmdline.length) fail(`the key is on a command line:\n${onCmdline.join('\n')}`);
    console.log(`read ${procs.size} command lines (app, host, strand work and claude among them): no key`);

    let files = 0;
    const others: string[] = [];
    for (const f of filesUnder(s.box)) {
      files++;
      const text = readFileSync(f).toString('latin1');
      if (text.includes(key)) fail(`the key is in a file: ${f}`);
      // Listed for the folders the key would be kept in; the rest (bundled libraries, Beads data) is noise.
      const near = f.startsWith(s.configDir + path.sep) || f.startsWith(s.profile + path.sep);
      if (near && HEX64.test(text)) others.push(path.relative(s.box, f));
      HEX64.lastIndex = 0;
    }
    if (!existsSync(s.profile)) fail(`the app did not use the profile folder ${s.profile}`);
    console.log(`read ${files} files under the sandbox (home, config, profile): no key`);
    console.log(`other 64-hex values in the config and profile folders (not the cockpit key): ${others.join(', ') || 'none'}`);

    await quitApp(app);
    launched = undefined;
    if (!(await portRefused(port))) fail(`port ${port} still accepts connections after the app quit`);
    console.log(`app quit; nothing listens on ${port}`);
    ok = true;
  } finally {
    if (launched) await quitApp(launched.app).catch(() => launched?.app.process().kill('SIGKILL'));
    const host = readHostFile(hostFile(s.configDir));
    if (host) {
      // End the sandbox's host and its sessions.
      const c = await withTimeout(connectHost(pipePath({ platform: 'linux', env: s.env, configDir: s.configDir, user: userInfo().username }), { key: host.key }, 'control')).catch(() => undefined);
      await (c ? withTimeout(c.request('end')) : undefined)?.catch(() => undefined);
      c?.close();
    }
    if (hostPid) {
      const pid = hostPid;
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      if (alive()) process.kill(pid, 'SIGTERM');
      // The host and its session write into the sandbox as they end: let them go before it is removed.
      await until('the sandbox host to exit', 15_000, () => (alive() ? undefined : true)).catch(() => process.kill(pid, 'SIGKILL'));
    }
    if (ok) rmSync(s.box, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    else console.error(`sandbox kept for inspection: ${s.box}`);
  }
  console.log('PASS: the cockpit key is on no command line and in no file');
}

main().catch((e) => {
  console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
