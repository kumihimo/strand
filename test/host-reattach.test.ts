import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connectHost, HostNotAnsweringError, HostTerminals, HostUnavailableError, NOT_ANSWERING, type HostClient } from '../src/host/client.ts';
import { readHostFile, writeHostFile } from '../src/host/hostfile.ts';
import { readJournal, writeJournal } from '../src/host/journal.ts';
import { recordStart, sessionsFor } from '../src/core/sessions.ts';
import { findHost } from '../src/host/launch.ts';
import { ensurePrivateDir, hostFile, journalFile, logFile, pipePath, runDir } from '../src/host/paths.ts';
import { encodeJson, serverHandshake, type Frame } from '../src/host/protocol.ts';
import { createHostServer } from '../src/host/server.ts';
import { Terminals, type PtyProcess, type SpawnPty } from '../src/host/terminals.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

// Reattach (RFC 0005 sections 2 and 3): the cockpit's control connection pings, a dead host is treated as none,
// and a host that does not answer the handshake within 2 s is reported as not answering.

const REPO = fileURLToPath(new URL('..', import.meta.url));
const RUN = pathToFileURL(join(REPO, 'src', 'host', 'run.ts')).href;
const posix = process.platform !== 'win32';
const KEY = 'a'.repeat(64);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(20);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const testPipe = (dir: string) => (posix ? join(dir, 'h.sock') : `\\\\.\\pipe\\strand-test-${randomBytes(8).toString('hex')}`);

/** Listen on `pipe`; when the test ends, destroy every connection, then close. */
async function listen(t: TestContext, server: Server, pipe: string, sockets: Set<Socket>): Promise<void> {
  await new Promise<void>((resolve) => server.listen(pipe, resolve));
  t.after(async () => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((r) => server.close(() => r()));
  });
}

/**
 * A host that answers the handshake and then every request with `ok`, until `silent` is set: from then on it
 * reads requests and answers none, and keeps the connection open, as a host that died under a half-open
 * connection would look.
 */
async function quietHost(t: TestContext) {
  const pipe = testPipe(tmpDir('strand-rq-'));
  const sockets = new Set<Socket>();
  const seen: string[] = [];
  const state = { silent: false };
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    serverHandshake(socket, { key: KEY, version: '1.0.0' }).then(
      ({ frames }) => {
        frames.onError = () => socket.destroy();
        frames.listen((f: Frame) => {
          const r = f.type === 0 ? (f.json as { id: number; op: string }) : undefined;
          if (!r) return;
          seen.push(r.op);
          if (state.silent) return;
          socket.write(encodeJson(r.op === 'list' ? { id: r.id, ok: true, terminals: [] } : { id: r.id, ok: true }));
        });
      },
      () => {},
    );
  });
  await listen(t, server, pipe, sockets);
  return { pipe, server, state, seen };
}

class FakePty implements PtyProcess {
  pid = 1;
  write() {}
  resize() {}
  kill() {}
  onData() {}
  onExit() {}
}

/** A real host server over the real manager and a fake pty. */
async function realHost(t: TestContext) {
  const spawn: SpawnPty = () => new FakePty();
  const terminals = new Terminals({ spawn, nodePath: 'NODE', cliPath: 'CLI', maxSessions: 4, env: { PATH: '/bin' } });
  const pipe = testPipe(tmpDir('strand-rr-'));
  const cwd = tmpDir('strand-rrepo-');
  const host = createHostServer({ terminals, key: KEY, hostId: 'b'.repeat(32), pipe, maxSessions: () => 4, log: () => {}, onSessionsChanged: () => {} });
  await new Promise<void>((resolve) => host.server.listen(pipe, resolve));
  t.after(() => host.close());
  return { pipe, cwd };
}

test('the control connection pings every interval; a host that stops answering is dropped and the listeners woken', async (t) => {
  const quiet = await quietHost(t);
  let pipe = quiet.pipe;
  const connect = async (): Promise<HostClient | undefined> => {
    try {
      return await connectHost(pipe, { key: KEY }, 'control');
    } catch {
      return undefined;
    }
  };
  let ensured = 0;
  const ht = new HostTerminals({
    configDir: '', root: '', env: {},
    find: connect,
    ensure: async () => {
      ensured++;
      return (await connect())!;
    },
    pingMs: 100,
    pingTimeoutMs: 100,
  });
  t.after(() => ht.close());
  let woken = 0;
  ht.onSessionEnded(() => woken++);
  assert.deepEqual(await ht.list(), []);
  await until(() => quiet.seen.filter((op) => op === 'ping').length >= 2, 2000);
  assert.equal(woken, 0, 'a host that answers its pings is kept');
  assert.deepEqual((await ht.host()).running, true);

  // The host goes quiet and takes no new connection: within one interval and one timeout it is seen as gone.
  quiet.state.silent = true;
  quiet.server.close();
  const at = Date.now();
  await until(() => woken === 1, 2000);
  assert.ok(Date.now() - at < 1000, `seen in ${Date.now() - at} ms`);
  assert.deepEqual(await ht.host(), { running: false }, 'a dead host is treated as none');

  // The next session start starts a new host.
  const next = await realHost(t);
  pipe = next.pipe;
  const info = await ht.start({ beadId: 'b-1', cwd: next.cwd, mode: 'work' });
  assert.equal(info.beadId, 'b-1');
  assert.equal(ensured, 1);
  assert.equal((await ht.liveFor('b-1'))?.id, info.id);
});

test('HostTerminals pings every 15 s by default', async (t) => {
  const quiet = await quietHost(t);
  const connect = () => connectHost(quiet.pipe, { key: KEY }, 'control');
  t.mock.timers.enable({ apis: ['setInterval'] });
  const ht = new HostTerminals({ configDir: '', root: '', env: {}, find: connect, ensure: connect });
  t.after(() => ht.close());
  await ht.list();
  t.mock.timers.tick(14_999);
  await sleep(50);
  assert.equal(quiet.seen.includes('ping'), false);
  t.mock.timers.tick(1);
  await until(() => quiet.seen.includes('ping'), 2000);
});

/** A sandboxed config, tracker, workspace and fake root, as the launcher sees them. Hosts and sessions are killed at the end. */
function sandbox(t: TestContext) {
  const configDir = tmpDir('strand-racfg-');
  const trackerDir = tmpDir('strand-ratrk-');
  const home = tmpDir('strand-rahome-');
  const root = tmpDir('strand-raroot-');
  const cwd = tmpDir('strand-rarepo-');
  mkdirSync(join(root, 'src', 'cli'), { recursive: true });
  // A stand-in strand.ts: says it is ready, then waits.
  writeFileSync(join(root, 'src', 'cli', 'strand.ts'), "console.log('READY');\nsetInterval(() => {}, 1000);\n");
  mkdirSync(join(root, 'src', 'host'), { recursive: true });
  writeFileSync(join(root, 'src', 'host', 'run.ts'), `import ${JSON.stringify(RUN)};\n`);
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ trackerDir, workspaceRoot: cwd }));
  const env: NodeJS.ProcessEnv = {
    ...baseEnv(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_RUNTIME_DIR: tmpDir('strand-rart-'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    STRAND_CONFIG_DIR: configDir,
    STRAND_WORKSPACE: cwd,
  };
  t.after(() => {
    const kill = (pid: number, group: boolean) => {
      try {
        process.kill(group && posix ? -pid : pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    };
    let logged: number[] = [];
    try {
      logged = [...readFileSync(logFile(configDir), 'utf8').matchAll(/started host \w+, pid (\d+)/g)].map((m) => Number(m[1]));
    } catch {
      // No host was started.
    }
    const info = readHostFile(hostFile(configDir));
    // A hung host's file names this process: never kill it.
    for (const pid of [...logged, ...(info ? [info.pid] : [])]) if (pid !== process.pid) kill(pid, false);
    for (const e of readJournal(journalFile(configDir))) kill(e.pgid ?? e.pid, true);
  });
  const pipe = pipePath({ platform: process.platform, env, configDir, user: userInfo().username });
  return { configDir, trackerDir, root, cwd, env, pipe };
}

test('a host process that is killed is seen as gone, and the next session start starts a new host', async (t) => {
  const sb = sandbox(t);
  // A killed host closes the pipe at once, so a short ping timeout only fails a ping that is slow on a busy machine.
  const ht = new HostTerminals({ configDir: sb.configDir, root: sb.root, env: sb.env, pingMs: 200, pingTimeoutMs: 2000 });
  t.after(() => ht.close());
  let woken = 0;
  ht.onSessionEnded(() => woken++);
  const first = await ht.start({ beadId: 'b-1', cwd: sb.cwd, mode: 'work' });
  const old = readHostFile(hostFile(sb.configDir))!;
  process.kill(old.pid, 'SIGKILL');
  await until(() => !alive(old.pid));
  await until(() => woken >= 1, 2000);
  assert.deepEqual(await ht.host(), { running: false });
  assert.deepEqual(await ht.list(), []);

  const second = await ht.start({ beadId: 'b-2', cwd: sb.cwd, mode: 'work' });
  assert.notEqual(second.id, first.id);
  const now = readHostFile(hostFile(sb.configDir))!;
  assert.notEqual(now.pid, old.pid, 'a new host runs');
  assert.deepEqual((await ht.list()).map((x) => x.beadId), ['b-2']);
});

/** Write a `host.json` naming this live process, and listen on the host's pipe without ever answering. */
async function hungHost(t: TestContext, sb: ReturnType<typeof sandbox>) {
  ensurePrivateDir(runDir(sb.configDir));
  writeHostFile(hostFile(sb.configDir), { protocol: 1, version: '1.0.0', pid: process.pid, key: KEY, id: 'c'.repeat(32), startedAt: new Date().toISOString() });
  if (posix) ensurePrivateDir(dirname(sb.pipe));
  const sockets = new Set<Socket>();
  const server = createServer((s) => {
    sockets.add(s);
    s.on('error', () => {});
  });
  await listen(t, server, sb.pipe, sockets);
}

test('a host that does not answer the handshake within 2 s is reported as not answering, and no second host starts', async (t) => {
  const sb = sandbox(t);
  await hungHost(t, sb);
  await assert.rejects(findHost(sb.configDir, sb.env), HostNotAnsweringError);

  const ht = new HostTerminals({ configDir: sb.configDir, root: sb.root, env: sb.env });
  t.after(() => ht.close());
  const at = Date.now();
  assert.deepEqual(await ht.host(), { running: false, notAnswering: true, message: NOT_ANSWERING });
  const took = Date.now() - at;
  assert.ok(took >= 1500 && took < 4000, `reported after ${took} ms`);
  assert.equal(NOT_ANSWERING, 'The session host is not answering');
  assert.deepEqual(await ht.list(), [], 'its sessions cannot be listed');

  await assert.rejects(ht.start({ beadId: 'b-1', cwd: sb.cwd, mode: 'work' }), (e: Error) => e instanceof HostUnavailableError && e.message === NOT_ANSWERING);
  assert.equal(existsSync(logFile(sb.configDir)), false, 'no host was spawned');
  assert.equal(readHostFile(hostFile(sb.configDir))?.pid, process.pid, 'its host file is left for End host');
});

test('a kept connection whose host stops answering its ping is reported as not answering', async (t) => {
  const quiet = await quietHost(t);
  let hung = false;
  const find = async () => {
    if (hung) throw new HostNotAnsweringError();
    return connectHost(quiet.pipe, { key: KEY }, 'control');
  };
  const ht = new HostTerminals({ configDir: '', root: '', env: {}, find, ensure: find, pingMs: 100, pingTimeoutMs: 100 });
  t.after(() => ht.close());
  assert.equal((await ht.host()).running, true);
  quiet.state.silent = true;
  hung = true;
  await sleep(400);
  assert.deepEqual(await ht.host(), { running: false, notAnswering: true, message: NOT_ANSWERING });
  hung = false;
  quiet.state.silent = false;
  assert.equal((await ht.host()).running, true, 'a host that answers again is used again');
});

test('End host on a host that does not answer kills the pid in host.json with its tree, records its sessions\' ends and removes host.json', async (t) => {
  const sb = sandbox(t);
  const sessionId = '0123abcd-0123-4abc-8def-0123456789ab';
  const hostId = 'd'.repeat(32);
  // A hung host: its command line is a host's; it listens on the pipe, never answers, and runs a child.
  const dir = tmpDir('strand-rahung-');
  mkdirSync(join(dir, 'src', 'host'), { recursive: true });
  const script = join(dir, 'src', 'host', 'run.ts');
  const childFile = join(dir, 'child.pid');
  writeFileSync(
    script,
    [
      "const { spawn } = require('node:child_process');",
      `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', ${JSON.stringify(sessionId)}], { stdio: 'ignore' });`,
      "require('node:net').createServer((s) => s.on('error', () => {})).listen(process.argv.at(-1), () => {",
      `  require('node:fs').writeFileSync(${JSON.stringify(childFile)}, String(child.pid));`,
      '});',
      'setInterval(() => {}, 1000);',
      '',
    ].join('\n'),
  );
  ensurePrivateDir(runDir(sb.configDir));
  if (posix) ensurePrivateDir(dirname(sb.pipe));
  let hungPid = 0;
  void runWith(process.execPath, [script, '--config-dir', sb.configDir, sb.pipe], { env: sb.env, detached: true, onSpawn: (p) => (hungPid = p) });
  await until(() => existsSync(childFile) && readFileSync(childFile, 'utf8') !== '');
  const childPid = Number(readFileSync(childFile, 'utf8'));
  t.after(() => {
    for (const pid of [hungPid, childPid]) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });
  writeHostFile(hostFile(sb.configDir), { protocol: 1, version: '1.0.0', pid: hungPid, key: KEY, id: hostId, startedAt: new Date().toISOString() });
  writeJournal(journalFile(sb.configDir), [{ hostId, sessionId, beadId: 'b-1', startedAt: new Date().toISOString(), trackerDir: sb.trackerDir, pid: childPid }], [{ id: hostId, pid: hungPid }]);
  recordStart(sb.trackerDir, { sessionId, beadId: 'b-1', host: hostId });

  const ht = new HostTerminals({ configDir: sb.configDir, root: sb.root, env: sb.env });
  t.after(() => ht.close());
  assert.deepEqual(await ht.host(), { running: false, notAnswering: true, message: NOT_ANSWERING });
  assert.equal(await ht.killHost(), true);
  assert.equal(alive(hungPid), false, 'the hung host still runs');
  await until(() => !alive(childPid), 5000);
  assert.equal(existsSync(hostFile(sb.configDir)), false);
  assert.ok(sessionsFor(sb.trackerDir, 'b-1')[0]!.endedAt, 'its session\'s end was not recorded');
  assert.deepEqual(readJournal(journalFile(sb.configDir)), []);
  assert.deepEqual(await ht.host(), { running: false });
  assert.equal(await ht.killHost(), false, 'nothing is left to kill');
});

test('End host never kills a host that answers', async (t) => {
  const quiet = await quietHost(t);
  let kills = 0;
  const find = () => connectHost(quiet.pipe, { key: KEY }, 'control');
  const ht = new HostTerminals({ configDir: '', root: '', env: {}, find, ensure: find, killHung: async () => (kills++, true) });
  t.after(() => ht.close());
  assert.equal(await ht.killHost(), false);
  assert.equal(kills, 0);
});
