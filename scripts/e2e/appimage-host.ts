/**
 * End-to-end check (Linux): sessions keep running after the AppImage app quits (RFC 0005 section 7, ADR 0037).
 *
 *   node scripts/e2e/appimage-host.ts [release/Strand-<version>.AppImage]
 *
 * Runs the AppImage in a sandbox (HOME, XDG folders, strand config and a demo workspace in a temp folder), so it
 * never touches the real config and runs beside an installed Strand. A stand-in for claude records its pid and
 * arguments and sleeps. The check starts a session through the cockpit API, quits the app, and asserts that the
 * session is still alive, that the host answers for it, and that the host and the session run from the per-version
 * copy, not the AppImage mount. Needs a display (the app opens its window), bd on PATH, and git.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { connectHost } from '../../src/host/client.ts';
import { readHostFile } from '../../src/host/hostfile.ts';
import { hostFile, pipePath } from '../../src/host/paths.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const VERSION = (JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;

function fail(msg: string): never {
  throw new Error(msg);
}

async function until<T>(what: string, ms: number, probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > end) fail(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 250));
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const exeOf = (pid: number): string => readlinkSync(`/proc/${pid}/exe`);
const ppidOf = (pid: number): number => Number(readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '').split(' ')[1]);
/** Every live pid whose executable is inside dir. */
function pidsUnder(dir: string): number[] {
  const out: number[] = [];
  for (const e of readdirSync('/proc')) {
    if (!/^\d+$/.test(e)) continue;
    try {
      if (exeOf(Number(e)).startsWith(dir + '/')) out.push(Number(e));
    } catch {
      // gone, or not ours
    }
  }
  return out;
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, cwd = ROOT): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (out += d));
    c.on('error', reject);
    c.on('exit', (code) => (code === 0 ? resolve(out) : reject(new Error(`${cmd} ${args.join(' ')} exited ${code}:\n${out}`))));
  });
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') fail('this check runs on Linux only');
  const appImage = path.resolve(process.argv[2] ?? path.join(ROOT, 'release', `Strand-${VERSION}.AppImage`));
  if (!existsSync(appImage)) fail(`no AppImage at ${appImage}: run npm run build:ui && npm run dist:linux`);

  const box = mkdtempSync(path.join(tmpdir(), 'strand-e2e-'));
  const home = path.join(box, 'home');
  const ws = path.join(box, 'ws');
  const configDir = path.join(ws, '.config');
  const marker = path.join(box, 'claude.txt');
  const fakeClaude = path.join(box, 'claude');
  for (const d of [home, path.join(home, '.config'), path.join(home, '.local', 'share'), path.join(home, '.cache')]) mkdirSync(d, { recursive: true });
  // The cockpit asks for the version first; only a session records itself.
  writeFileSync(
    fakeClaude,
    `#!/bin/sh\nif [ "$1" = --version ]; then echo '2.0.0 (Claude Code)'; exit 0; fi\n{ echo "$$"; pwd; printf '%s\\n' "$@"; } > '${marker}'\nexec sleep 3600\n`,
  );
  chmodSync(fakeClaude, 0o755);

  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith('BEADS_') || k.startsWith('STRAND_') || k.startsWith('ELECTRON_') || k.startsWith('CLAUDE')) delete base[k];
  const env: NodeJS.ProcessEnv = {
    ...base,
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    E2E_TEST_APP_DATA_DIR: path.join(box, 'gitbutler'),
    GIT_AUTHOR_NAME: 'Strand E2E',
    GIT_AUTHOR_EMAIL: 'e2e@strand.invalid',
    GIT_COMMITTER_NAME: 'Strand E2E',
    GIT_COMMITTER_EMAIL: 'e2e@strand.invalid',
    BD_NON_INTERACTIVE: '1',
    STRAND_WORKSPACE: ws,
    STRAND_CONFIG_DIR: configDir,
    STRAND_CLAUDE_PATH: fakeClaude,
    STRAND_COCKPIT_PORT: '0',
    STRAND_NO_UPDATE: '1',
  };

  let app: ChildProcess | undefined;
  let hostPid: number | undefined;
  let ok = false;
  try {
    const seeded = await run(process.execPath, [path.join(ROOT, 'scripts', 'seed-demo.ts'), ws], env);
    const bead = /\bbuild=(\S+)/.exec(seeded)?.[1] ?? fail(`no build bead in the seed output:\n${seeded}`);
    console.log(`seeded ${ws}; session bead ${bead}`);

    app = spawn(appImage, [], { env, stdio: 'ignore', detached: true });
    const instance = await until('the cockpit instance file', 60_000, () => {
      try {
        return JSON.parse(readFileSync(path.join(configDir, 'cockpit.json'), 'utf8')) as { port: number; key: string; pid: number };
      } catch {
        return undefined;
      }
    });
    const url = `http://127.0.0.1:${instance.port}`;
    const headers = { cookie: `strand_key=${instance.key}`, 'content-type': 'application/json', origin: url };
    const mount = path.dirname(exeOf(instance.pid).replace(/\/resources\/.*$/, '/x'));
    console.log(`app up: cockpit on ${url}, AppImage mounted at ${mount}`);

    const res = await until('a session start the cockpit accepts', 30_000, async () => {
      const r = await fetch(`${url}/api/beads/${bead}/session`, { method: 'POST', headers, body: JSON.stringify({ mode: 'work' }) });
      if (r.status === 201) return (await r.json()) as { terminal: { id: string } };
      if (r.status === 503) return undefined; // the board may still be loading
      fail(`session start answered ${r.status}: ${await r.text()}`);
    });
    const [claudePid, claudeCwd, ...claudeArgs] = await until('the stand-in claude', 30_000, () => {
      const t = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : [];
      return t.length > 2 ? t : undefined;
    });
    const sessionPid = Number(claudePid);
    const host = readHostFile(hostFile(configDir)) ?? fail('no host.json after the session started');
    hostPid = host.pid;
    const copy = path.join(home, '.local', 'share', 'strand', 'host', VERSION);
    console.log(`session ${res.terminal.id}: claude pid ${sessionPid} in ${claudeCwd}; host pid ${hostPid}`);

    // Before the quit: the host and the session's strand work run from the copy, not the mount.
    if (!exeOf(hostPid).startsWith(copy + '/')) fail(`the host runs ${exeOf(hostPid)}, not from ${copy}`);
    const work = ppidOf(sessionPid);
    if (!exeOf(work).startsWith(copy + '/')) fail(`strand work (pid ${work}) runs ${exeOf(work)}, not from ${copy}`);
    const pluginDir = claudeArgs[claudeArgs.indexOf('--plugin-dir') + 1];
    if (!claudeArgs.includes('--plugin-dir') || !pluginDir?.startsWith(copy)) fail(`claude's --plugin-dir is ${pluginDir}, not the copy ${copy}`);

    // Quit the app as the OS would, then wait for the AppImage to exit and its mount to go.
    const main = pidsUnder(mount).find((p) => !readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('--type=') && exeOf(p).endsWith('/strand'));
    if (!main) fail('no Electron main process found under the mount');
    process.kill(main, 'SIGTERM');
    await until('the AppImage to exit', 30_000, () => (app!.exitCode !== null || app!.signalCode !== null || !alive(app!.pid!) ? true : undefined));
    await until('the AppImage mount to go', 15_000, () => (readFileSync('/proc/mounts', 'utf8').includes(` ${mount} `) ? undefined : true));
    const left = pidsUnder(mount);
    if (left.length) fail(`processes still run from the mount: ${left.join(', ')}`);
    console.log('app quit; mount gone');

    // After the quit: give a dying process time to die, then the session and the host must still be there.
    await new Promise((r) => setTimeout(r, 3000));
    if (!alive(sessionPid)) fail('the session died with the app');
    if (!alive(hostPid)) fail('the host died with the app');
    const client = await connectHost(pipePath({ platform: 'linux', env, configDir, user: userInfo().username }), { key: host.key }, 'control');
    try {
      const list = await client.request('list');
      const text = JSON.stringify(list);
      if (!list.ok || !text.includes(res.terminal.id)) fail(`the host does not list terminal ${res.terminal.id}: ${text}`);
      console.log('host still lists the session');
      await client.request('end').catch(() => undefined);
    } finally {
      client.close();
    }
    ok = true;
  } finally {
    if (app?.pid && alive(app.pid)) process.kill(-app.pid, 'SIGKILL');
    if (hostPid && alive(hostPid)) process.kill(hostPid, 'SIGTERM');
    for (const p of pidsUnder(box)) process.kill(p, 'SIGKILL');
    if (ok) rmSync(box, { recursive: true, force: true });
    else console.error(`sandbox kept for inspection: ${box}`);
  }
  console.log('PASS: sessions keep running after the AppImage app quits');
}

main().catch((e) => {
  console.error(`FAIL: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
