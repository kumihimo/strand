import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { connectHost, HostTerminals, HostUnavailableError, type HostClient, type HostResponse } from '../src/host/client.ts';
import { readHostFile } from '../src/host/hostfile.ts';
import { readJournal, writeJournal } from '../src/host/journal.ts';
import { ensureHost, failDeadHost, findHost, killHungHost, lockBusy, pruneOtherCopies, sweepIfDead } from '../src/host/launch.ts';
import { COPY_ENTRIES, hostCopiesDir, PACKAGED_MARKER } from '../src/host/copy.ts';
import { homeDir } from '../src/core/config.ts';
import { ensurePrivateDir, hostFile, journalFile, lockFile, logFile, pipePath, runDir } from '../src/host/paths.ts';
import { PROTOCOL, serverHandshake } from '../src/host/protocol.ts';
import { TerminalBusyError, TerminalLimitError } from '../src/host/terminals.ts';
import { failedSessions, recordStart, sessionsFor } from '../src/core/sessions.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { killHosts } from './fixtures/hosts.ts';
import { tmpDir } from './fixtures/tmp.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const LAUNCH = pathToFileURL(join(REPO, 'src', 'host', 'launch.ts')).href;
const HOSTFILE = pathToFileURL(join(REPO, 'src', 'host', 'hostfile.ts')).href;
const RUN = pathToFileURL(join(REPO, 'src', 'host', 'run.ts')).href;
const posix = process.platform !== 'win32';

/** A fake `strand.ts`: says it is ready and where it runs from, then waits. */
const FAKE_CLI = "console.log('READY ' + import.meta.filename);\nsetInterval(() => {}, 1000);\n";

type Sandbox = { configDir: string; trackerDir: string; root: string; cwd: string; env: NodeJS.ProcessEnv; pids: Set<number> };

/** Every host pid the log names. */
function hostPids(configDir: string): number[] {
  try {
    return [...readFileSync(logFile(configDir), 'utf8').matchAll(/started host \w+, pid (\d+)/g)].map((m) => Number(m[1]));
  } catch {
    return [];
  }
}

/** A config, tracker, runtime folder and fake root. Every host, session and extra pid is killed when the test ends. */
function sandbox(t: TestContext, extraEnv: NodeJS.ProcessEnv = {}): Sandbox {
  const configDir = tmpDir('strand-lcfg-');
  const trackerDir = tmpDir('strand-ltrk-');
  const home = tmpDir('strand-lhome-');
  const runtime = tmpDir('strand-lrt-');
  const root = tmpDir('strand-lroot-');
  const cwd = tmpDir('strand-lrepo-');
  mkdirSync(join(root, 'src', 'cli'), { recursive: true });
  writeFileSync(join(root, 'src', 'cli', 'strand.ts'), FAKE_CLI);
  // The launcher runs <root>/src/host/run.ts: here, a stub that runs this checkout's host.
  mkdirSync(join(root, 'src', 'host'), { recursive: true });
  writeFileSync(join(root, 'src', 'host', 'run.ts'), `import ${JSON.stringify(RUN)};\n`);
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ trackerDir, workspaceRoot: cwd }));
  const env: NodeJS.ProcessEnv = {
    ...baseEnv(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_RUNTIME_DIR: runtime,
    XDG_DATA_HOME: join(home, '.local', 'share'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    STRAND_CONFIG_DIR: configDir,
    STRAND_WORKSPACE: cwd,
    ...extraEnv,
  };
  const pids = new Set<number>();
  t.after(() => killHosts(configDir, pids));
  return { configDir, trackerDir, root, cwd, env, pids };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait until `cond` holds, polling. */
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

/** A pid that has ended: a child that exits at once. */
async function deadPid(sb: Sandbox): Promise<number> {
  let pid = 0;
  await runWith(process.execPath, ['-e', ''], { env: sb.env, onSpawn: (p) => (pid = p) });
  await until(() => !alive(pid));
  return pid;
}

/** A live process that is not this one; killed when the test ends. */
function livePid(sb: Sandbox): number {
  let pid = 0;
  void runWith(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: sb.env, onSpawn: (p) => (pid = p) });
  sb.pids.add(pid);
  return pid;
}

function writeLock(sb: Sandbox, body: string): void {
  ensurePrivateDir(runDir(sb.configDir));
  writeFileSync(lockFile(sb.configDir), body, { mode: 0o600 });
}

function launcherLines(sb: Sandbox): string[] {
  return readFileSync(logFile(sb.configDir), 'utf8').split('\n').filter((l) => /launcher \d+: starting the host/.test(l));
}

test('findHost and HostTerminals with no host start nothing', async (t) => {
  const sb = sandbox(t);
  assert.equal(await findHost(sb.configDir, sb.env), undefined);
  const ht = new HostTerminals({ configDir: sb.configDir, root: sb.root, env: sb.env });
  t.after(() => ht.close());
  assert.deepEqual(await ht.list(), []);
  assert.equal(await ht.get('t-1'), undefined);
  assert.equal(await ht.liveFor('b-1'), undefined);
  assert.equal(await ht.typeLine('b-1', 'hi'), 0);
  assert.equal(await ht.kill('t-1'), false);
  assert.equal(await ht.attach('t-1', () => {}, () => {}), undefined);
  await sleep(300);
  assert.equal(existsSync(hostFile(sb.configDir)), false);
  assert.equal(existsSync(lockFile(sb.configDir)), false);
  assert.equal(existsSync(logFile(sb.configDir)), false);
});

test('ensureHost starts a host and HostTerminals runs a session through it', async (t) => {
  const sb = sandbox(t, { STRAND_COCKPIT_MAX_SESSIONS: '1' });
  const ht = new HostTerminals({ configDir: sb.configDir, root: sb.root, env: sb.env });
  t.after(() => ht.close());
  const info = await ht.start({ beadId: 'b-1', cwd: sb.cwd, mode: 'work' });
  assert.equal(info.beadId, 'b-1');
  assert.equal(info.mode, 'work');
  assert.equal(existsSync(lockFile(sb.configDir)), false, 'the lock is removed once the host answers');
  assert.equal(launcherLines(sb).length, 1);
  assert.equal((await ht.liveFor('b-1'))?.id, info.id);
  assert.equal((await ht.get(info.id))?.id, info.id);
  assert.deepEqual((await ht.list()).map((x) => x.id), [info.id]);

  let text = '';
  let exitCode: number | undefined;
  const a = await ht.attach(info.id, (b) => (text += b.toString('utf8')), (code) => (exitCode = code));
  assert.ok(a);
  await until(() => /READY/.test(a.scrollback.toString('utf8') + text));

  await assert.rejects(ht.start({ beadId: 'b-1', cwd: sb.cwd, mode: 'work' }), TerminalBusyError);
  await assert.rejects(ht.start({ beadId: 'b-2', cwd: sb.cwd, mode: 'work' }), TerminalLimitError);
  await assert.rejects(ht.start({ beadId: 'b 3', cwd: sb.cwd, mode: 'work' }), (e: Error) => !(e instanceof TerminalBusyError) && /bead/.test(e.message));
  assert.equal(await ht.typeLine('b-1', 'hello'), 1);
  assert.equal(await ht.write(info.id, 'x'), true);
  assert.equal(await ht.resize(info.id, 100, 30), true);
  assert.equal(await ht.write(randomUUID(), 'x'), false);
  assert.equal(await ht.attach('not-a-terminal-id', () => {}, () => {}), undefined);
  assert.equal(await ht.attach(randomUUID(), () => {}, () => {}), undefined);

  assert.equal(await ht.kill(info.id), true);
  await until(() => exitCode !== undefined);
  a.detach();
  assert.equal(launcherLines(sb).length, 1, 'one host served every call');
});

test('HostTerminals reconnects once when its control connection closed', async (t) => {
  const sb = sandbox(t);
  const ht = new HostTerminals({ configDir: sb.configDir, root: sb.root, env: sb.env });
  t.after(() => ht.close());
  await ht.start({ beadId: 'b-1', cwd: sb.cwd, mode: 'work' });
  const first = readHostFile(hostFile(sb.configDir))!;
  // On win32 the session can outlive its killed host, and the next host's sweep drops it from the journal.
  for (const e of readJournal(journalFile(sb.configDir))) sb.pids.add(e.pid);
  process.kill(first.pid, 'SIGKILL');
  await until(() => !alive(first.pid));
  const c = await ensureHost({ configDir: sb.configDir, root: sb.root, env: sb.env });
  t.after(() => c.close());
  assert.notEqual(readHostFile(hostFile(sb.configDir))!.pid, first.pid);
  assert.deepEqual(await ht.list(), [], 'the list comes from the new host');
  const info = await ht.start({ beadId: 'b-2', cwd: sb.cwd, mode: 'work' });
  assert.equal((await ht.liveFor('b-2'))?.id, info.id);
});

test('two processes calling ensureHost at once share one host and one spawn', async (t) => {
  const sb = sandbox(t);
  const script = join(tmpDir('strand-lscript-'), 'ensure.mjs');
  writeFileSync(
    script,
    [
      `import { ensureHost } from ${JSON.stringify(LAUNCH)};`,
      `import { readHostFile } from ${JSON.stringify(HOSTFILE)};`,
      'import { join } from "node:path";',
      'const [configDir, root] = process.argv.slice(2);',
      'const env = process.env;',
      'const c = await ensureHost({ configDir, root, env });',
      'const r = await c.request("ping");',
      'console.log("HOST " + readHostFile(join(configDir, "host.json")).pid + " " + r.hostId);',
      'c.close();',
      '',
    ].join('\n'),
  );
  const go = () => runWith(process.execPath, [script, sb.configDir, sb.root], { env: sb.env, onSpawn: (p) => sb.pids.add(p) });
  const [a, b] = await Promise.all([go(), go()]);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  const ha = /HOST (\d+ \w+)/.exec(a.stdout)?.[1];
  const hb = /HOST (\d+ \w+)/.exec(b.stdout)?.[1];
  assert.ok(ha, a.stdout);
  assert.equal(ha, hb);
  assert.equal(launcherLines(sb).length, 1);
  assert.equal(hostPids(sb.configDir).length, 1);
  assert.equal(existsSync(lockFile(sb.configDir)), false);
});

test('concurrent ensureHost calls in one process share one start', async (t) => {
  const sb = sandbox(t);
  const o = { configDir: sb.configDir, root: sb.root, env: sb.env };
  const [a, b] = await Promise.all([ensureHost(o), ensureHost(o)]);
  t.after(() => {
    a.close();
    b.close();
  });
  assert.notEqual(a, b, 'each caller owns its connection');
  assert.equal((await a.request('ping')).hostId, (await b.request('ping')).hostId);
  assert.equal(launcherLines(sb).length, 1);
});

test('a lock left by a dead pid is cleared and the host starts', async (t) => {
  const sb = sandbox(t);
  writeLock(sb, JSON.stringify({ pid: await deadPid(sb), at: new Date().toISOString() }));
  const c = await ensureHost({ configDir: sb.configDir, root: sb.root, env: sb.env });
  t.after(() => c.close());
  assert.equal((await c.request('ping')).ok, true);
  assert.equal(existsSync(lockFile(sb.configDir)), false);
});

test('a lock older than 30 s is cleared even when its pid is alive', async (t) => {
  const sb = sandbox(t);
  writeLock(sb, JSON.stringify({ pid: livePid(sb), at: new Date(Date.now() - 60_000).toISOString() }));
  const c = await ensureHost({ configDir: sb.configDir, root: sb.root, env: sb.env });
  t.after(() => c.close());
  assert.equal((await c.request('ping')).ok, true);
});

test('an unreadable lock is cleared and the host starts', async (t) => {
  const sb = sandbox(t);
  writeLock(sb, 'not json');
  const c = await ensureHost({ configDir: sb.configDir, root: sb.root, env: sb.env, now: () => Date.now() + 5000 });
  t.after(() => c.close());
  assert.equal((await c.request('ping')).ok, true);
});

test('a stale lock that another launcher replaced before the clear is left alone, and nothing spawns', async (t) => {
  const sb = sandbox(t);
  writeLock(sb, JSON.stringify({ pid: await deadPid(sb), at: new Date().toISOString() }));
  const theirs = JSON.stringify({ pid: livePid(sb), at: new Date().toISOString() });
  // Between our stale check and our clear, another launcher clears the same stale lock and takes its own.
  const beforeClear = () => writeLock(sb, theirs);
  await assert.rejects(ensureHost({ configDir: sb.configDir, root: sb.root, env: sb.env, waitMs: 500, beforeClear }), /another Strand process/i);
  assert.equal(readFileSync(lockFile(sb.configDir), 'utf8'), theirs, 'the other launcher keeps its lock');
  assert.equal(existsSync(logFile(sb.configDir)), false, 'no launcher spawned');
  assert.deepEqual(readdirSync(runDir(sb.configDir)).filter((f) => f !== 'host.lock'), [], 'no renamed lock is left behind');
});

test('two processes clearing the same stale lock at once make one spawn', async (t) => {
  const sb = sandbox(t);
  writeLock(sb, JSON.stringify({ pid: await deadPid(sb), at: new Date().toISOString() }));
  const script = join(tmpDir('strand-lscript-'), 'ensure.mjs');
  writeFileSync(
    script,
    [
      `import { ensureHost } from ${JSON.stringify(LAUNCH)};`,
      'const [configDir, root] = process.argv.slice(2);',
      'const env = process.env;',
      'const c = await ensureHost({ configDir, root, env });',
      'console.log("HOST " + (await c.request("ping")).hostId);',
      'c.close();',
      '',
    ].join('\n'),
  );
  const go = () => runWith(process.execPath, [script, sb.configDir, sb.root], { env: sb.env, onSpawn: (p) => sb.pids.add(p) });
  const runs = await Promise.all([go(), go(), go()]);
  for (const r of runs) assert.equal(r.code, 0, r.stderr);
  assert.equal(new Set(runs.map((r) => /HOST (\w+)/.exec(r.stdout)?.[1])).size, 1);
  assert.equal(launcherLines(sb).length, 1);
  assert.equal(existsSync(lockFile(sb.configDir)), false);
});

test('a fresh lock held by another live process makes ensureHost wait, then fail clearly, starting nothing', async (t) => {
  const sb = sandbox(t);
  const pid = livePid(sb);
  const body = JSON.stringify({ pid, at: new Date().toISOString() });
  writeLock(sb, body);
  const began = Date.now();
  await assert.rejects(ensureHost({ configDir: sb.configDir, root: sb.root, env: sb.env, waitMs: 500 }), /another Strand process is starting the session host/i);
  assert.ok(Date.now() - began >= 450);
  assert.equal(readFileSync(lockFile(sb.configDir), 'utf8'), body, 'the other process keeps its lock');
  assert.equal(existsSync(hostFile(sb.configDir)), false);
});

test('a host that fails to start is reported with the log path, and the lock is removed', async (t) => {
  const sb = sandbox(t);
  const broken = tmpDir('strand-lbroken-');
  await assert.rejects(ensureHost({ configDir: sb.configDir, root: broken, env: sb.env, waitMs: 5000 }), /session host .*host\.log/);
  assert.equal(existsSync(lockFile(sb.configDir)), false);
});

test('sweepIfDead after a SIGKILLed host ends its index entry, empties the journal and removes host.json', { skip: !posix }, async (t) => {
  const sb = sandbox(t);
  const ht = new HostTerminals({ configDir: sb.configDir, root: sb.root, env: sb.env });
  t.after(() => ht.close());
  const info = await ht.start({ beadId: 'b-1', cwd: sb.cwd, mode: 'work' });
  const host = readHostFile(hostFile(sb.configDir))!;
  const entry = readJournal(journalFile(sb.configDir)).find((e) => e.beadId === 'b-1')!;
  recordStart(sb.trackerDir, { sessionId: entry.sessionId, beadId: 'b-1', host: host.id });
  assert.ok(info.id);
  assert.equal(await sweepIfDead(sb.configDir, sb.env), false, 'a live host is not swept');
  ht.close();
  process.kill(host.pid, 'SIGKILL');
  await until(() => !alive(host.pid));
  // An entry of another host (say, one that started meanwhile) is not the dead host's to end.
  const other = { ...entry, hostId: 'f'.repeat(32), sessionId: randomUUID(), beadId: 'b-9', pid: livePid(sb) };
  delete (other as { pgid?: number }).pgid;
  writeJournal(journalFile(sb.configDir), [...readJournal(journalFile(sb.configDir)), other]);
  assert.equal(await sweepIfDead(sb.configDir, sb.env), true);
  assert.equal(existsSync(hostFile(sb.configDir)), false);
  assert.deepEqual(readJournal(journalFile(sb.configDir)), [other]);
  assert.ok(sessionsFor(sb.trackerDir, 'b-1')[0]!.endedAt, 'the index entry was not ended');
  assert.equal(await sweepIfDead(sb.configDir, sb.env), false, 'nothing left to sweep');
});

test('AT-1 a host that dies while the app runs fails its sessions; one found dead at the start does not', { skip: !posix }, async (t) => {
  for (const running of [true, false]) {
    const sb = sandbox(t);
    const ht = new HostTerminals({ configDir: sb.configDir, root: sb.root, env: sb.env });
    t.after(() => ht.close());
    await ht.start({ beadId: 'b-1', cwd: sb.cwd, mode: 'work' });
    const host = readHostFile(hostFile(sb.configDir))!;
    const { sessionId } = readJournal(journalFile(sb.configDir)).find((e) => e.beadId === 'b-1')!;
    recordStart(sb.trackerDir, { sessionId, beadId: 'b-1', host: host.id });
    assert.equal(await failDeadHost(sb.configDir, sb.env), false, 'a live host is left alone');
    ht.close();
    process.kill(host.pid, 'SIGKILL');
    await until(() => !alive(host.pid));
    assert.equal(await (running ? failDeadHost : sweepIfDead)(sb.configDir, sb.env), true);
    assert.deepEqual(failedSessions(sb.trackerDir).map((f) => f.sessionId), running ? [sessionId] : []);
  }
});

test('AT-1 a hung host that the engineer ends fails no session, also when the app looks just as it is gone', { skip: !posix }, async (t) => {
  const sb = sandbox(t);
  const ht = new HostTerminals({ configDir: sb.configDir, root: sb.root, env: sb.env });
  t.after(() => ht.close());
  await ht.start({ beadId: 'b-1', cwd: sb.cwd, mode: 'work' });
  const host = readHostFile(hostFile(sb.configDir))!;
  const { sessionId } = readJournal(journalFile(sb.configDir)).find((e) => e.beadId === 'b-1')!;
  recordStart(sb.trackerDir, { sessionId, beadId: 'b-1', host: host.id });
  ht.close();
  const kill = async (pid: number) => {
    process.kill(pid, 'SIGKILL');
    await until(() => !alive(pid));
    await failDeadHost(sb.configDir, sb.env);
  };
  assert.equal(await killHungHost(sb.configDir, sb.env, process.platform, { kill }), true);
  assert.equal(existsSync(hostFile(sb.configDir)), false);
  assert.ok(sessionsFor(sb.trackerDir, 'b-1')[0]!.endedAt);
  assert.deepEqual(failedSessions(sb.trackerDir), []);
  assert.equal(existsSync(lockFile(sb.configDir)), false);
});

/** A server that completes the handshake with `key`, then runs `onConnection`. */
async function fakeHost(t: TestContext, key: string, onConnection: (s: Socket, role: string) => void): Promise<string> {
  const dir = tmpDir('strand-lfake-');
  const pipe = pipePath({ platform: process.platform, env: {}, configDir: dir, user: userInfo().username });
  mkdirSync(runDir(dir), { recursive: true });
  const sockets = new Set<Socket>();
  const server = createServer((s) => {
    sockets.add(s);
    s.on('error', () => {});
    serverHandshake(s, { key }).then((h) => onConnection(s, h.role), () => {});
  });
  await new Promise<void>((r) => server.listen(pipe, r));
  t.after(() => {
    for (const s of sockets) s.destroy();
    return new Promise<void>((r) => server.close(() => r()));
  });
  return pipe;
}

const KEY = 'a'.repeat(64);

test('a request the host never answers times out and is dropped', async (t) => {
  const pipe = await fakeHost(t, KEY, () => {});
  const c = await connectHost(pipe, { key: KEY }, 'control', { requestTimeoutMs: 200 });
  t.after(() => c.close());
  const began = Date.now();
  await assert.rejects(c.request('ping'), /did not answer within 0\.2 s/);
  assert.ok(Date.now() - began >= 150);
  assert.equal(c.closed, false, 'a timeout does not close the connection');
});

test('a throwing stream handler closes that stream and does not escape', async (t) => {
  const { encodeBinary, encodeJson } = await import('../src/host/protocol.ts');
  const pipe = await fakeHost(t, KEY, (s) => {
    s.write(encodeBinary(Buffer.from('hello')));
    s.write(encodeJson({ t: 'exit', code: 0 }));
  });
  const uncaught: unknown[] = [];
  const onUncaught = (e: unknown) => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  t.after(() => process.off('uncaughtException', onUncaught));
  const c = await connectHost(pipe, { key: KEY }, 'control');
  t.after(() => c.close());
  let closed = false;
  let exited = false;
  await c.stream(randomUUID(), {
    onData: () => {
      throw new Error('handler failed');
    },
    onExit: () => (exited = true),
    onClose: () => (closed = true),
  });
  await until(() => closed, 2000);
  await sleep(50);
  assert.equal(exited, false, 'nothing is delivered after the stream closed');
  assert.deepEqual(uncaught, []);
});

test('HostTerminals attach calls onClose when the host closes a live stream, and not after a detach', async (t) => {
  const { encodeBinary } = await import('../src/host/protocol.ts');
  const pipe = await fakeHost(t, KEY, (s, role) => {
    if (!role.startsWith('stream:')) return;
    s.write(encodeBinary(Buffer.from('scrollback')));
    setTimeout(() => s.destroy(), 50);
  });
  const ht = new HostTerminals({ configDir: '', root: '', env: {}, find: () => connectHost(pipe, { key: KEY }, 'control') });
  t.after(() => ht.close());
  let closes = 0;
  const a = await ht.attach(randomUUID(), () => {}, () => {}, () => closes++);
  assert.equal(a?.scrollback.toString('utf8'), 'scrollback');
  await until(() => closes === 1, 2000);
  let detachedCloses = 0;
  const b = await ht.attach(randomUUID(), () => {}, () => {}, () => detachedCloses++);
  b!.detach();
  await sleep(150);
  assert.equal(closes, 1);
  assert.equal(detachedCloses, 0, 'a detach is not a close');
});

/** A control client over no socket: each request is answered by `answer`. */
function fakeClient(answer: (op: string) => HostResponse | Error, requests: string[] = []): HostClient {
  let closed = false;
  return {
    version: 'test',
    protocol: PROTOCOL,
    get closed() {
      return closed;
    },
    request: async (op) => {
      requests.push(op);
      const r = answer(op);
      if (r instanceof Error) {
        closed = true;
        throw r;
      }
      return r;
    },
    stream: async () => {
      throw new Error('no streams here');
    },
    close: () => void (closed = true),
  };
}

const STARTED = { id: randomUUID(), beadId: 'b-1', mode: 'work' as const, startedAt: '2026-12-01T10:00:00Z' };
const START = { beadId: 'b-1', cwd: '/repo', mode: 'work' as const };

test('HostTerminals.start waits for a stopping host to go, then starts the session on a new host', async (t) => {
  const stopping = fakeClient(() => ({ id: 1, ok: false, code: 'stopping', error: 'The session host is stopping. Try again in a moment.' }));
  const fresh = fakeClient(() => ({ id: 1, ok: true, terminal: STARTED }));
  let ensures = 0;
  let finds = 0;
  const ht = new HostTerminals({
    configDir: '',
    root: '',
    env: {},
    ensure: async () => (ensures++ === 0 ? stopping : fresh),
    // The stopping host still answers twice, then is gone.
    find: async () => (finds++ < 2 ? fakeClient(() => ({ id: 1, ok: true })) : undefined),
  });
  t.after(() => ht.close());
  assert.deepEqual(await ht.start(START), STARTED);
  assert.equal(ensures, 2, 'the host is ensured once more after the old one went');
  assert.equal(finds, 3);
});

test('HostTerminals.start gives a HostUnavailableError when a stopping host does not go in time', async (t) => {
  const stopping = fakeClient(() => ({ id: 1, ok: false, code: 'stopping', error: 'The session host is stopping. Try again in a moment.' }));
  const ht = new HostTerminals({ configDir: '', root: '', env: {}, ensure: async () => stopping, find: async () => fakeClient(() => ({ id: 1, ok: true })), goneWaitMs: 300 });
  t.after(() => ht.close());
  await assert.rejects(ht.start(START), HostUnavailableError);
});

test('HostTerminals.start maps a host that cannot be reached or a closed connection to HostUnavailableError, sending start once', async (t) => {
  const down = new HostTerminals({ configDir: '', root: '', env: {}, ensure: async () => Promise.reject(new Error('The session host did not answer within 10000 ms')) });
  t.after(() => down.close());
  await assert.rejects(down.start(START), (e: Error) => e instanceof HostUnavailableError && /did not answer within 10000 ms/.test(e.message));
  const requests: string[] = [];
  const closing = new HostTerminals({
    configDir: '',
    root: '',
    env: {},
    ensure: async () => fakeClient(() => new Error('The connection to the session host was closed.'), requests),
  });
  t.after(() => closing.close());
  await assert.rejects(closing.start(START), HostUnavailableError);
  assert.deepEqual(requests, ['start'], 'start is not sent again: it may have started');
  const refused = new HostTerminals({ configDir: '', root: '', env: {}, ensure: async () => fakeClient(() => ({ id: 1, ok: false, code: 'invalid', error: 'bad bead id' })) });
  t.after(() => refused.close());
  await assert.rejects(refused.start(START), (e: Error) => !(e instanceof HostUnavailableError) && /bad bead id/.test(e.message));
});

test('HostTerminals.host says preparing while a start makes the copy, and not after', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const fresh = fakeClient(() => ({ id: 1, ok: true, terminal: STARTED }));
  const ht = new HostTerminals({
    configDir: '',
    root: '',
    env: {},
    ensure: async (onPreparing) => {
      onPreparing(true);
      await gate;
      onPreparing(false);
      return fresh;
    },
    find: async () => undefined,
  });
  t.after(() => ht.close());
  const started = ht.start(START);
  await until(async () => ((await ht.host()) as { preparing?: boolean }).preparing === true);
  assert.deepEqual(await ht.host(), { running: false, preparing: true });
  release();
  await started;
  assert.equal(((await ht.host()) as { preparing?: boolean }).preparing, undefined);
});

/** Make the sandbox's fake root look like an installed app: every copy entry, a version and the packaged marker. */
function packaged(sb: Sandbox, version = '1.2.3'): void {
  writeFileSync(join(sb.root, 'package.json'), JSON.stringify({ name: 'strand', version }));
  for (const e of COPY_ENTRIES) if (e !== 'package.json') mkdirSync(join(sb.root, e), { recursive: true });
  writeFileSync(join(sb.root, PACKAGED_MARKER), '');
}

const copiesOf = (sb: Sandbox) => hostCopiesDir(process.platform, sb.env, homeDir(sb.env));

test('a packaged host and its sessions run from the per-version copy, never from the install folder', async (t) => {
  const sb = sandbox(t);
  packaged(sb);
  const base = copiesOf(sb);
  mkdirSync(join(base, '1.0.0'), { recursive: true });
  // The bundled Node is a stand-in here, so the test's own Node runs the host.
  const c = await ensureHost({ configDir: sb.configDir, root: sb.root, env: sb.env, node: process.execPath });
  t.after(() => c.close());
  const copy = join(base, '1.2.3');
  assert.ok(existsSync(join(copy, 'complete')));
  assert.ok(readFileSync(logFile(sb.configDir), 'utf8').includes(`starting the host from ${copy}\n`));
  assert.deepEqual(readdirSync(base).sort(), ['1.2.3'], 'the copy of another version is deleted once no host runs from it');
  const ht = new HostTerminals({ configDir: sb.configDir, root: sb.root, env: sb.env, ensure: async () => c });
  t.after(() => ht.close());
  const info = await ht.start({ beadId: 'b-1', cwd: sb.cwd, mode: 'work' });
  let text = '';
  const a = await ht.attach(info.id, (b) => (text += b.toString('utf8')), () => {});
  assert.ok(a);
  t.after(() => a.detach());
  await until(() => /READY .+?\r?\n/.test(a.scrollback.toString('utf8') + text)); // the whole line: it can come in two parts
  const ran = /READY (.+?)\r?\n/.exec(a.scrollback.toString('utf8') + text)![1]!;
  assert.equal(ran, join(copy, 'src', 'cli', 'strand.ts'));
});

test('a packaged start reports preparing around the copy, made before the start lock; a ready copy reports nothing', async (t) => {
  const sb = sandbox(t);
  packaged(sb);
  const events: string[] = [];
  const onPreparing = (v: boolean) => events.push(`${v}${existsSync(lockFile(sb.configDir)) ? ' locked' : ''}`);
  const c = await ensureHost({ configDir: sb.configDir, root: sb.root, env: sb.env, node: process.execPath, onPreparing });
  assert.deepEqual(events, ['true', 'false'], 'the copy runs outside the 30 s start lock');
  await c.request('end').catch(() => undefined);
  c.close();
  await until(async () => (await findHost(sb.configDir, sb.env)) === undefined);
  const again = await ensureHost({ configDir: sb.configDir, root: sb.root, env: sb.env, node: process.execPath, onPreparing });
  t.after(() => again.close());
  assert.deepEqual(events, ['true', 'false'], 'a complete copy is not prepared again');
});

test('a checkout runs the host from the checkout, with no copy', async (t) => {
  const sb = sandbox(t);
  const events: boolean[] = [];
  const c = await ensureHost({ configDir: sb.configDir, root: sb.root, env: sb.env, onPreparing: (v) => events.push(v) });
  t.after(() => c.close());
  assert.equal(existsSync(copiesOf(sb)), false);
  assert.deepEqual(events, []);
  assert.ok(readFileSync(logFile(sb.configDir), 'utf8').includes(`starting the host from ${sb.root}\n`));
});

test('pruneOtherCopies keeps this version and a live host\'s, deletes the rest, and does nothing in a checkout', async (t) => {
  const sb = sandbox(t);
  const base = copiesOf(sb);
  for (const v of ['0.8.0', '0.9.0', '1.2.3']) mkdirSync(join(base, v), { recursive: true });
  assert.deepEqual(pruneOtherCopies({ configDir: sb.configDir, root: sb.root, env: sb.env }), [], 'a checkout deletes nothing');
  packaged(sb);
  const hostInfo = (pid: number) => ({ protocol: 1, version: '0.9.0', pid, key: 'a'.repeat(64), id: 'b'.repeat(32), startedAt: new Date().toISOString() });
  writeFileSync(hostFile(sb.configDir), JSON.stringify(hostInfo(livePid(sb))));
  assert.deepEqual(pruneOtherCopies({ configDir: sb.configDir, root: sb.root, env: sb.env }), ['0.8.0']);
  writeFileSync(hostFile(sb.configDir), JSON.stringify(hostInfo(await deadPid(sb))));
  assert.deepEqual(pruneOtherCopies({ configDir: sb.configDir, root: sb.root, env: sb.env }), ['0.9.0']);
  assert.deepEqual(readdirSync(base), ['1.2.3']);
});

test('a dev cockpit starts and finds its own host, apart from the installed app\'s', async (t) => {
  const sb = sandbox(t);
  const devEnv = { ...sb.env, STRAND_DEV: '1' };
  const devDir = join(sb.configDir, 'dev');
  t.after(() => killHosts(devDir));
  const installed = await ensureHost({ configDir: sb.configDir, root: sb.root, env: sb.env });
  t.after(() => installed.close());
  const dev = await ensureHost({ configDir: sb.configDir, root: sb.root, env: devEnv });
  t.after(() => dev.close());
  const devInfo = readHostFile(hostFile(devDir));
  const info = readHostFile(hostFile(sb.configDir));
  assert.ok(devInfo && info, 'each host writes its own host.json');
  assert.notEqual(devInfo.id, info.id);
  assert.notEqual(devInfo.pid, info.pid);
  const found = await findHost(sb.configDir, devEnv);
  t.after(() => found?.close());
  assert.ok(found, 'the dev cockpit finds the dev host');
  assert.ok(existsSync(logFile(devDir)), 'the dev host logs in its own run folder');
});

test('lockBusy: on Windows an EPERM from the exclusive create is a lock being deleted, so it is busy; nothing else is', () => {
  const err = (code: string) => Object.assign(new Error(code), { code });
  assert.equal(lockBusy(err('EPERM'), 'win32'), true);
  assert.equal(lockBusy(err('EPERM'), 'linux'), false);
  assert.equal(lockBusy(err('EACCES'), 'win32'), false);
  assert.equal(lockBusy(err('ENOENT'), 'win32'), false);
  assert.equal(lockBusy(new Error('no code'), 'win32'), false);
});
