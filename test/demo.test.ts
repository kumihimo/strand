// npm run app:demo (scripts/demo.ts, RFC 0005 section 13). This file's process gets a home of its own first, so the
// seed's git and bd calls and anything they write land in the sandbox, never in the engineer's home.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { userInfo } from 'node:os';
import { join, relative, sep } from 'node:path';
import { END_ANSWER_MS, type HostClient, type HostResponse } from '../src/host/client.ts';
import { hostDir, hostFile, pipePath } from '../src/host/paths.ts';
import { userDataDir } from '../electron/handoff.ts';
import { askReset, demoEnv, demoPaths, makePrivate, runDemo, type DemoOptions } from '../scripts/demo.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

const box = tmpDir('strand-demo-');
const home = join(box, 'home');
const appData = join(home, 'AppData', 'Roaming');
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.APPDATA = appData;
process.env.LOCALAPPDATA = join(home, 'AppData', 'Local');
process.env.XDG_CONFIG_HOME = join(home, '.config');
process.env.XDG_DATA_HOME = join(home, '.local', 'share');
process.env.XDG_RUNTIME_DIR = join(box, 'run');
for (const k of ['BEADS_DIR', 'BEADS_ACTOR', 'STRAND_CONFIG_DIR', 'STRAND_WORKSPACE', 'STRAND_DEV']) delete process.env[k];
mkdirSync(process.env.XDG_CONFIG_HOME, { recursive: true });
mkdirSync(appData, { recursive: true });

// bd writes its own user files on any call, so the probe gets a home of its own, outside the sandbox it checks.
const probeHome = tmpDir('strand-demo-probe-');
const hasBd = await runWith('bd', ['--version'], { env: { ...baseEnv(), HOME: probeHome, USERPROFILE: probeHome, XDG_CONFIG_HOME: join(probeHome, '.config') } }).then(
  (r) => r.code === 0,
  () => false,
);

let checkouts = 0;

/** A fresh fake checkout under the sandbox: the demo lives in its .demo folder. */
function checkout(): string {
  const root = join(box, `checkout-${checkouts++}`);
  mkdirSync(root);
  return root;
}

/** Every file under dir with its size and mtime, skipping `skip` (a folder). */
function tree(dir: string, skip?: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (skip && (p === skip || p.startsWith(skip + sep))) continue;
      if (e.isDirectory()) walk(p);
      else {
        const s = statSync(p);
        out.set(relative(dir, p), `${s.size}:${s.mtimeMs}`);
      }
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

type Launch = { env: NodeJS.ProcessEnv };

/** Options with a fake launcher and prompt; `host` stands in for a running demo host. */
function opts(root: string, extra: Partial<DemoOptions> = {}): { o: DemoOptions; launches: Launch[]; asked: string[]; lines: string[] } {
  const launches: Launch[] = [];
  const asked: string[] = [];
  const lines: string[] = [];
  const o: DemoOptions = {
    root,
    env: baseEnv(),
    launch: async (env) => {
      launches.push({ env });
      return 0;
    },
    ask: async (q) => {
      asked.push(q);
      return true;
    },
    out: (s) => lines.push(s),
    ...extra,
  };
  return { o, launches, asked, lines };
}

/** A fake control connection: `list` answers with `n` terminals, every request is recorded, with its time limit. */
function fakeHost(n: number, ops: string[], limits: Record<string, number | undefined> = {}): HostClient {
  return {
    version: '0.0.0',
    protocol: 1,
    closed: false,
    async request(op: string, _body?: Record<string, unknown>, timeoutMs?: number): Promise<HostResponse> {
      ops.push(op);
      limits[op] = timeoutMs;
      if (op === 'list') return { id: 1, ok: true, terminals: Array.from({ length: n }, (_, i) => ({ id: `t${i}` })) };
      return { id: 1, ok: true };
    },
    async stream() {
      throw new Error('no stream');
    },
    close() {},
  };
}

/** Listen on a pipe or socket path and count who connects. */
async function listen(path: string): Promise<{ server: Server; count: () => number }> {
  let n = 0;
  const server = createServer((s) => {
    n++;
    s.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, resolve);
  });
  return { server, count: () => n };
}

test('demoPaths puts config, workspace, tracker and the Electron profile under <checkout>/.demo', () => {
  const p = demoPaths(join(box, 'co'));
  assert.deepEqual(p, {
    root: join(box, 'co', '.demo'),
    config: join(box, 'co', '.demo', 'config'),
    workspace: join(box, 'co', '.demo', 'workspace'),
    tracker: join(box, 'co', '.demo', 'tracker'),
    electron: join(box, 'co', '.demo', 'electron'),
  });
});

test('demoEnv points the app at the demo and keeps the engineer home, APPDATA and XDG_CONFIG_HOME', () => {
  const p = demoPaths(join(box, 'co'));
  const env = demoEnv(p, {
    HOME: '/h',
    APPDATA: 'C:\\A',
    XDG_CONFIG_HOME: '/x',
    PATH: '/bin',
    BEADS_DIR: '/real/.beads',
    BEADS_ACTOR: 'me',
    STRAND_CONFIG_DIR: '/real',
    SDLC_CONFIG_DIR: '/real-legacy',
    STRAND_DEV: '1',
    STRAND_HOST_PIPE: 'p',
    STRAND_HOST_ID: 'i',
    STRAND_SESSION_TOKEN: 't',
    STRAND_SESSION_ID: 's',
    STRAND_BEAD_ID: 'b',
    ELECTRON_RUN_AS_NODE: '1',
  });
  assert.equal(env.STRAND_CONFIG_DIR, p.config);
  assert.equal(env.STRAND_WORKSPACE, p.workspace);
  assert.equal(env.STRAND_ELECTRON_PROFILE, p.electron);
  assert.equal(env.STRAND_NO_UPDATE, '1');
  // The demo's sessions load the plugin from the checkout.
  assert.equal(env.STRAND_PLUGIN_DIR, join(box, 'co'));
  assert.equal(env.HOME, '/h');
  assert.equal(env.APPDATA, 'C:\\A');
  assert.equal(env.XDG_CONFIG_HOME, '/x');
  assert.equal(env.PATH, '/bin');
  // Nothing of the real tracker, config or a cockpit session reaches the demo app.
  for (const k of ['BEADS_DIR', 'BEADS_ACTOR', 'SDLC_CONFIG_DIR', 'STRAND_DEV', 'STRAND_HOST_PIPE', 'STRAND_HOST_ID', 'STRAND_SESSION_TOKEN', 'STRAND_SESSION_ID', 'STRAND_BEAD_ID', 'ELECTRON_RUN_AS_NODE']) {
    assert.equal(env[k], undefined, k);
  }
});

test('a fresh run seeds .demo and launches the app on it, writing nothing outside .demo', { skip: hasBd ? false : 'bd not on PATH' }, async (t) => {
  const root = checkout();
  // The engineer's real state, as this sandbox has it: config, tracker and the host pipes.
  const realConfigDir = join(appData, 'strand');
  const realTracker = join(home, 'dev', 'tracker');
  mkdirSync(join(realTracker, '.beads'), { recursive: true });
  writeFileSync(join(realTracker, '.beads', 'issues.jsonl'), '{}\n');
  mkdirSync(realConfigDir, { recursive: true });
  writeFileSync(join(realConfigDir, 'config.json'), JSON.stringify({ workspaceRoot: join(home, 'dev') }));
  const servers: { server: Server; count: () => number }[] = [];
  t.after(() => {
    for (const s of servers) s.server.close();
  });
  for (const dev of [false, true]) {
    const env = dev ? { STRAND_DEV: '1' } : {};
    const p = pipePath({ platform: process.platform, env: baseEnv(), configDir: hostDir(realConfigDir, env), user: userInfo().username });
    if (process.platform !== 'win32') mkdirSync(join(p, '..'), { recursive: true });
    servers.push(await listen(p));
  }
  const before = tree(box, join(root, '.demo'));

  const { o, launches, asked } = opts(root);
  assert.equal(await runDemo(o), 0);
  // Outside .demo, nothing in the sandbox changed: not the real config, not the real tracker, not the home.
  assert.deepEqual(tree(box, join(root, '.demo')), before);
  for (const s of servers) assert.equal(s.count(), 0, 'the real host pipe was never reached');

  const p = demoPaths(root);
  assert.deepEqual(asked, [], 'no demo host runs, so nothing to ask');
  assert.equal(launches.length, 1);
  const env = launches[0]!.env;
  assert.equal(env.STRAND_CONFIG_DIR, p.config);
  assert.equal(env.STRAND_WORKSPACE, p.workspace);
  assert.equal(env.STRAND_ELECTRON_PROFILE, p.electron);
  assert.equal(env.STRAND_NO_UPDATE, '1');
  assert.equal(env.HOME, home);
  assert.equal(env.APPDATA, appData);
  assert.equal(env.XDG_CONFIG_HOME, process.env.XDG_CONFIG_HOME);
  // The demo config names the demo tracker and workspace; the seed filled them.
  const cfg = JSON.parse(readFileSync(join(p.config, 'config.json'), 'utf8')) as Record<string, unknown>;
  assert.deepEqual(cfg, { workspaceRoot: p.workspace, trackerDir: p.tracker, branches: 'worktree', tray: 'off' });
  assert.ok(existsSync(join(p.tracker, '.beads')));
  assert.ok(existsSync(join(p.workspace, 'orders-service', 'README.md')));
  const listed = await runWith('bd', ['list', '--all', '--json', '--limit', '0'], { cwd: p.tracker, env: { ...baseEnv(), BEADS_DIR: join(p.tracker, '.beads') } });
  assert.ok((JSON.parse(listed.stdout) as unknown[]).length >= 9, listed.stderr);
});

test('a run with no demo host removes .demo and seeds it again', async () => {
  const root = checkout();
  const p = demoPaths(root);
  mkdirSync(p.tracker, { recursive: true });
  writeFileSync(join(p.tracker, 'old.txt'), 'old');
  const seeded: string[] = [];
  const { o, launches } = opts(root, {
    seed: async (q) => {
      seeded.push(q.tracker);
      assert.equal(existsSync(join(q.tracker, 'old.txt')), false, 'the old demo is gone before the seed');
    },
  });
  assert.equal(await runDemo(o), 0);
  assert.deepEqual(seeded, [p.tracker]);
  assert.equal(launches.length, 1);
  assert.ok(existsSync(join(p.config, 'config.json')));
});

test('a running demo host with yes: ends it, resets and launches', async () => {
  const root = checkout();
  const p = demoPaths(root);
  mkdirSync(p.tracker, { recursive: true });
  writeFileSync(join(p.tracker, 'old.txt'), 'old');
  const ops: string[] = [];
  const limits: Record<string, number | undefined> = {};
  let finds = 0;
  const found: string[] = [];
  const { o, launches, asked } = opts(root, {
    seed: async () => {},
    findHost: async (configDir, env) => {
      found.push(hostDir(configDir, env));
      // Answers until it is ended.
      return ops.includes('end') ? undefined : (finds++, fakeHost(2, ops, limits));
    },
  });
  assert.equal(await runDemo(o), 0);
  assert.deepEqual(asked, ["End the demo's 2 sessions and reset?"]);
  assert.deepEqual(ops, ['list', 'end']);
  // End host answers once its sessions have ended, which takes longer than a request's default 10 s.
  assert.equal(limits.end, END_ANSWER_MS);
  // The dev app keeps its host in the demo config's dev folder.
  assert.equal(found[0], join(p.config, 'dev'));
  assert.equal(existsSync(join(p.tracker, 'old.txt')), false);
  assert.equal(launches.length, 1);
  assert.ok(finds >= 1);
});

test('a running demo host with no: opens the app on the existing demo, unchanged', async () => {
  const root = checkout();
  const p = demoPaths(root);
  mkdirSync(p.tracker, { recursive: true });
  writeFileSync(join(p.tracker, 'old.txt'), 'old');
  const ops: string[] = [];
  let seeded = false;
  const { o, launches, asked } = opts(root, {
    seed: async () => {
      seeded = true;
    },
    findHost: async () => fakeHost(1, ops),
    ask: async (q) => {
      asked.push(q);
      return false;
    },
  });
  assert.equal(await runDemo(o), 0);
  assert.deepEqual(asked, ["End the demo's 1 session and reset?"]);
  assert.deepEqual(ops, ['list']);
  assert.equal(seeded, false);
  assert.ok(existsSync(join(p.tracker, 'old.txt')));
  assert.equal(launches.length, 1);
  assert.equal(launches[0]!.env.STRAND_CONFIG_DIR, p.config);
});

test('askReset opens the existing demo when stdin is not a terminal, and says so', async () => {
  const lines: string[] = [];
  const yes = await askReset("End the demo's 2 sessions and reset?", { isTTY: false, input: process.stdin, out: (s) => lines.push(s) });
  assert.equal(yes, false);
  assert.match(lines.join('\n'), /not a terminal/);
  assert.match(lines.join('\n'), /existing demo/);
});

test('the demo app and a real app have their own profile, lock, config, host.json and host pipe', () => {
  const p = demoPaths(join(box, 'co'));
  const engineer: NodeJS.ProcessEnv = { HOME: home, APPDATA: appData, XDG_CONFIG_HOME: join(home, '.config'), XDG_RUNTIME_DIR: '/run/user/1000', TMPDIR: '/tmp/u' };
  const demo = { ...demoEnv(p, engineer), STRAND_DEV: '1' };
  const realConfig = join(appData, 'strand');
  const user = userInfo().username;
  for (const packaged of [true, false]) {
    // The real app: the installed one (no STRAND_DEV) or a checkout's (STRAND_DEV=1), with no STRAND_CONFIG_DIR.
    const real = packaged ? engineer : { ...engineer, STRAND_DEV: '1' };
    // Electron's single-instance lock lives in the profile (userData) folder.
    assert.notEqual(userDataDir(appData, { packaged, env: demo }), userDataDir(appData, { packaged, env: real }));
    assert.equal(userDataDir(appData, { packaged: false, env: demo }), p.electron);
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const demoHost = hostDir(p.config, demo, platform);
      const realHost = hostDir(realConfig, real, platform);
      assert.notEqual(demoHost, realHost);
      assert.notEqual(hostFile(demoHost), hostFile(realHost));
      assert.notEqual(pipePath({ platform, env: demo, configDir: demoHost, user }), pipePath({ platform, env: real, configDir: realHost, user }));
    }
  }
});

test('makePrivate on Windows drops what a folder inherits and leaves the user, SYSTEM and Administrators', { skip: process.platform !== 'win32' }, () => {
  const parent = tmpDir('strand-private-');
  const icacls = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe');
  // What a checkout outside the profile can hand down: everyone may modify it.
  assert.equal(spawnSync(icacls, [parent, '/grant', '*S-1-1-0:(OI)(CI)M'], { windowsHide: true }).status, 0);
  const dir = join(parent, '.demo');
  mkdirSync(dir);
  makePrivate(dir);
  mkdirSync(join(dir, 'config'));
  for (const d of [dir, join(dir, 'config')]) {
    const acl = spawnSync(icacls, [d], { windowsHide: true, encoding: 'utf8' }).stdout;
    const who = acl
      .split(/\r?\n/)
      .map((l) => l.replace(d, '').trim())
      .filter((l) => l.includes(':('))
      .map((l) => l.slice(0, l.indexOf(':(')));
    assert.deepEqual(new Set(who), new Set([`${process.env.USERDOMAIN}\\${userInfo().username}`, 'NT AUTHORITY\\SYSTEM', 'BUILTIN\\Administrators']), acl);
  }
});

test('makePrivate on POSIX sets mode 0700', { skip: process.platform === 'win32' }, () => {
  const dir = tmpDir('strand-private-');
  chmodSync(dir, 0o777);
  makePrivate(dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});
