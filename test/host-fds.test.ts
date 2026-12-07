import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Socket } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeInheritedFds, inheritedToClose, linkFromStat, nodeOwnFds } from '../src/host/fds.ts';
import { connectHost, type HostClient } from '../src/host/client.ts';
import { readHostFile } from '../src/host/hostfile.ts';
import { readJournal } from '../src/host/journal.ts';
import { hostFile, journalFile, pipePath } from '../src/host/paths.ts';
import { baseEnv } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const RUN = join(REPO, 'src', 'host', 'run.ts');
const linux = process.platform === 'linux';

test('inheritedToClose picks paths and sockets above stdio, and keeps paired pipes, anon inodes, stdio and kept fds', () => {
  const fds = [
    { fd: 0, link: '/dev/null' },
    { fd: 1, link: '/home/u/.config/strand/host.log' },
    { fd: 2, link: '/home/u/.config/strand/host.log' },
    { fd: 3, link: 'anon_inode:[eventpoll]' },
    { fd: 4, link: 'anon_inode:[eventfd]' },
    { fd: 5, link: 'pipe:[1234]' },
    { fd: 6, link: 'pipe:[1234]' },
    { fd: 21, link: '/tmp/.mount_StrandXyz/resources.pak' },
    { fd: 7, link: '/dev/dri/renderD129' },
    { fd: 8, link: 'socket:[5678]' },
    { fd: 9, link: '/home/u/.config/Strand/Local Storage/leveldb/LOCK' },
    { fd: 10, link: '/memfd:shared (deleted)' },
    { fd: 11, link: 'anon_inode:[io_uring]' },
    { fd: 12, link: 'socket:[9999]' },
  ];
  assert.deepEqual(inheritedToClose(fds), [7, 8, 9, 10, 12, 21]);
  assert.deepEqual(inheritedToClose(fds, new Set([12])), [7, 8, 9, 10, 21]);
  assert.deepEqual(inheritedToClose([]), []);
});

test('inheritedToClose closes a lone pipe end, such as the AppImage keepalive pipe, and keeps pipes with both ends here', () => {
  const fds = [
    { fd: 0, link: 'pipe:[9]' },
    { fd: 3, link: 'pipe:[79379997]' },
    { fd: 6, link: 'pipe:[11]' },
    { fd: 7, link: 'pipe:[11]' },
    { fd: 12, link: 'pipe:[12]' },
    { fd: 13, link: 'pipe:[12]' },
    // macOS spells no inode, so a pipe there cannot be paired and stays.
    { fd: 14, link: 'pipe:' },
  ];
  assert.deepEqual(inheritedToClose(fds), [3]);
  assert.deepEqual(inheritedToClose(fds, new Set([3])), []);
});

test('nodeOwnFds keeps the IPC channel Node was handed, and nothing for a bad value', () => {
  assert.deepEqual([...nodeOwnFds({ NODE_CHANNEL_FD: '3' })], [3]);
  assert.deepEqual([...nodeOwnFds({})], []);
  assert.deepEqual([...nodeOwnFds({ NODE_CHANNEL_FD: 'x' })], []);
});

test('linkFromStat spells what fstat says as a /proc link, for macOS', () => {
  const st = (kind: string) => ({
    isSocket: () => kind === 'socket',
    isFIFO: () => kind === 'fifo',
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'dir',
    isCharacterDevice: () => kind === 'char',
    isBlockDevice: () => kind === 'block',
  });
  assert.equal(linkFromStat(st('socket')), 'socket:');
  assert.equal(linkFromStat(st('fifo')), 'pipe:');
  for (const k of ['file', 'dir', 'char', 'block']) assert.equal(linkFromStat(st(k)), '/', k);
  assert.equal(linkFromStat(st('kqueue')), 'anon_inode:');
  const links = ['socket:', 'pipe:', '/', 'anon_inode:'].map((link, i) => ({ fd: 3 + i, link }));
  assert.deepEqual(inheritedToClose(links), [3, 5]);
});

test('closeInheritedFds closes nothing on Windows', () => {
  assert.deepEqual(closeInheritedFds('win32', {}), []);
});

/** The links of every open fd of `pid`, by fd. */
function fdLinks(pid: number): Map<number, string> {
  const out = new Map<number, string>();
  for (const name of readdirSync(`/proc/${pid}/fd`)) {
    try {
      out.set(Number(name), readlinkSync(`/proc/${pid}/fd/${name}`));
    } catch {
      // Closed meanwhile.
    }
  }
  return out;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(get: () => T | undefined | Promise<T | undefined>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(20);
  }
}

/** Kill `child` when the test ends. */
function reap(t: TestContext, child: ChildProcess): void {
  t.after(() => {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  });
}

test('a host started with an inherited file and socket holds neither, and still runs a session that holds neither', { skip: !linux }, async (t) => {
  const configDir = tmpDir('strand-fcfg-');
  const trackerDir = tmpDir('strand-ftrk-');
  const home = tmpDir('strand-fhome-');
  const runtime = tmpDir('strand-frt-');
  const root = tmpDir('strand-froot-');
  const cwd = tmpDir('strand-frepo-');
  const app = tmpDir('strand-fapp-');
  mkdirSync(join(root, 'src', 'cli'), { recursive: true });
  writeFileSync(join(root, 'src', 'cli', 'strand.ts'), "console.log('FDS READY');\nsetInterval(() => {}, 1000);\n");
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ trackerDir, workspaceRoot: cwd }));
  const env: NodeJS.ProcessEnv = {
    ...baseEnv(),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_RUNTIME_DIR: runtime,
    STRAND_CONFIG_DIR: configDir,
    STRAND_WORKSPACE: cwd,
  };

  // What the app would leave open: a file of its install folder and a socket.
  const appFile = join(app, 'resources.pak');
  writeFileSync(appFile, 'pak');
  const fileFd = openSync(appFile, 'r');
  t.after(() => closeSync(fileFd));
  const server = createServer();
  await new Promise<void>((r) => server.listen(join(app, 'app.sock'), r));
  t.after(() => server.close());
  const sock: Socket = await new Promise((r) => {
    const s = connect(join(app, 'app.sock'), () => r(s));
  });
  t.after(() => sock.destroy());
  const log = openSync(join(home, 'host.log'), 'a');
  t.after(() => closeSync(log));
  const stdio: ['ignore', number, number, number, Socket] = ['ignore', log, log, fileFd, sock];

  // A plain child shows the two really are passed on: it holds both at fds 3 and 4.
  const control = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env, stdio, shell: false });
  reap(t, control);
  const held = await until(() => {
    const l = fdLinks(control.pid!);
    return l.get(3) === appFile && l.get(4)?.startsWith('socket:') ? l : undefined;
  });
  const sockLink = held.get(4)!;

  const host = spawn(process.execPath, [RUN, '--config-dir', configDir, '--root', root, '--idle-ms', '5000'], { env, stdio, shell: false });
  reap(t, host);
  const pipe = pipePath({ platform: process.platform, env, configDir, user: userInfo().username });
  const c: HostClient = await until(async () => {
    const info = readHostFile(hostFile(configDir));
    if (!info || info.pid !== host.pid) return undefined;
    try {
      return await connectHost(pipe, { key: info.key }, 'control');
    } catch {
      return undefined;
    }
  });
  t.after(() => c.close());
  assert.equal((await c.request('ping')).ok, true);

  const hostLinks = [...fdLinks(host.pid!).values()];
  assert.ok(!hostLinks.includes(appFile), `the host holds ${appFile}: ${hostLinks.join(', ')}`);
  assert.ok(!hostLinks.includes(sockLink), `the host holds the app's ${sockLink}: ${hostLinks.join(', ')}`);

  const r = await c.request('start', { beadId: 'b-1', mode: 'work', cwd });
  assert.equal(r.ok, true, JSON.stringify(r));
  const entry = readJournal(journalFile(configDir)).find((x) => x.sessionId === r.sessionId);
  assert.ok(entry, 'no journal entry for the session');
  t.after(() => {
    try {
      process.kill(-(entry.pgid ?? entry.pid), 'SIGKILL');
    } catch {
      // Already gone.
    }
  });
  let out = '';
  const s = await c.stream((r.terminal as { id: string }).id, { onData: (b) => (out += b.toString('utf8')) });
  t.after(() => s.close());
  await until(() => (out.includes('FDS READY') ? true : undefined));
  const sessionLinks = [...fdLinks(entry.pid).values()];
  assert.ok(!sessionLinks.includes(appFile), `the session holds ${appFile}: ${sessionLinks.join(', ')}`);
  assert.ok(!sessionLinks.includes(sockLink), `the session holds the app's ${sockLink}: ${sessionLinks.join(', ')}`);
  await c.request('end').catch(() => undefined);
});
