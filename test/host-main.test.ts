import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_END_GRACE_MS, DEFAULT_END_LIMIT_MS, DEFAULT_IDLE_MS, parseArgs } from '../src/host/main.ts';
import { createLog } from '../src/host/log.ts';
import { connectHost, type HostClient } from '../src/host/client.ts';
import { readHostFile, writeHostFile, type HostInfo } from '../src/host/hostfile.ts';
import { readJournal, writeJournal } from '../src/host/journal.ts';
import { ensurePrivateDir, hostFile, journalFile, logFile, pipePath, runDir } from '../src/host/paths.ts';
import { recordStart, sessionsFor } from '../src/core/sessions.ts';
import { strandVersion } from '../src/core/version.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { processesNaming } from './fixtures/processes.ts';
import { tmpDir } from './fixtures/tmp.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const MAIN = join(REPO, 'src', 'host', 'run.ts');
const posix = process.platform !== 'win32';
const MARKER = 'CHILD-OUTPUT-MARKER';

/** A child that ignores every signal it can, with the session id (its last argument) in its command line. */
const STUBBORN_CHILD = "for (const s of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(s, () => {}); setInterval(() => {}, 1000);";

/**
 * A fake `strand.ts`: prints its argv and which host variables are set (never their values), then waits. A
 * stubborn one ignores every signal it can and first starts a child that does the same and names the session id.
 */
function fakeCli(ignoreHup: boolean, stubborn = false, quitLayers?: number): string {
  return [
    // As Claude Code does with Ctrl+C: each press first takes away a layer (a running turn, a dialog), then asks
    // "Press Ctrl-C again to exit", and the press after that quits, after its own clean-up (a file named for the session).
    quitLayers !== undefined
      ? `let layers = ${quitLayers}; let armed = false; process.stdin.setRawMode?.(true); process.stdin.on('data', (b) => { for (const x of b) { if (x !== 3) continue; if (layers > 0) { layers--; console.log('Interrupted'); } else if (armed) { require('node:fs').writeFileSync(require('node:path').join(process.cwd(), 'quit-' + process.argv.at(-1)), 'bye'); process.exit(0); } else { armed = true; console.log('Press Ctrl-C again to exit'); } } });`
      : '',
    ignoreHup || stubborn ? "process.on('SIGHUP', () => {});" : '',
    stubborn ? "process.on('SIGTERM', () => {}); process.on('SIGINT', () => {});" : '',
    stubborn
      ? `console.log('CHILD ' + require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(STUBBORN_CHILD)}, process.argv.at(-1)], { stdio: 'ignore' }).pid);`
      : '',
    "const names = ['STRAND_HOST_PIPE', 'STRAND_HOST_ID', 'STRAND_SESSION_TOKEN'];",
    "console.log('ARGV ' + JSON.stringify(process.argv.slice(2)));",
    "console.log('ENV ' + names.map((k) => k + '=' + (process.env[k] ? 'set' : 'unset')).join(' '));",
    `console.log('${MARKER} READY');`,
    'setInterval(() => {}, 1000);',
    '',
  ].join('\n');
}

type Sandbox = {
  configDir: string;
  trackerDir: string;
  root: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  pipe: string;
  /** Process groups (pty pids) to kill when the test ends. */
  groups: Set<number>;
  /** Host pids, recorded at spawn and killed when the test ends. */
  pids: Set<number>;
  /** Every host started, awaited when the test ends. */
  hosts: Promise<unknown>[];
};

/** A config folder, tracker, runtime folder and fake root; every child is killed when the test ends. */
function sandbox(t: TestContext, o: { ignoreHup?: boolean; stubborn?: boolean; quitLayers?: number } = {}): Sandbox {
  const configDir = tmpDir('strand-hcfg-');
  const trackerDir = tmpDir('strand-htrk-');
  const home = tmpDir('strand-hhome-');
  const runtime = tmpDir('strand-hrt-');
  const root = tmpDir('strand-hroot-');
  const cwd = tmpDir('strand-hrepo-');
  mkdirSync(join(root, 'src', 'cli'), { recursive: true });
  writeFileSync(join(root, 'src', 'cli', 'strand.ts'), fakeCli(o.ignoreHup === true, o.stubborn === true, o.quitLayers));
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ trackerDir, workspaceRoot: cwd }));
  const env: NodeJS.ProcessEnv = {
    ...baseEnv(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_RUNTIME_DIR: runtime,
    STRAND_CONFIG_DIR: configDir,
    STRAND_WORKSPACE: cwd,
  };
  const pipe = pipePath({ platform: process.platform, env, configDir, user: userInfo().username });
  const groups = new Set<number>();
  const pids = new Set<number>();
  const hosts: Promise<unknown>[] = [];
  t.after(async () => {
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    await within(Promise.all(hosts), 3000);
    for (const g of groups) {
      try {
        if (posix) process.kill(-g, 'SIGKILL');
        else process.kill(g);
      } catch {
        // Already gone.
      }
    }
  });
  return { configDir, trackerDir, root, cwd, env, pipe, groups, pids, hosts };
}

type Host = { done: Promise<{ code: number; stdout: string; stderr: string }>; exited: () => boolean };

/** Start a host process; the sandbox kills it when the test ends. */
function startHost(sb: Sandbox, idleMs?: number, entry = MAIN, extra: string[] = []): Host {
  const args = [entry, '--config-dir', sb.configDir, '--root', sb.root, ...extra];
  if (idleMs !== undefined) args.push('--idle-ms', String(idleMs));
  let over = false;
  const done = runWith(process.execPath, args, { env: sb.env, onSpawn: (pid) => sb.pids.add(pid) });
  void done.then(() => (over = true));
  sb.hosts.push(done);
  return { done, exited: () => over };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `p`'s value, or undefined after `ms`; the timer does not outlive the answer. */
async function within<T>(p: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<undefined>((r) => (timer = setTimeout(() => r(undefined), ms)))]);
  } finally {
    clearTimeout(timer);
  }
}

/** Wait until `cond` holds, polling. */
async function until(cond: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(20);
  }
}

/** Wait for a host (other than `notPid`) to answer a ping; return its info and a control client. */
async function waitUp(t: TestContext, sb: Sandbox, notPid?: number): Promise<{ info: HostInfo; c: HostClient }> {
  let got: { info: HostInfo; c: HostClient } | undefined;
  await until(async () => {
    const info = readHostFile(hostFile(sb.configDir));
    if (!info || info.pid === notPid) return false;
    try {
      const c = await connectHost(sb.pipe, { key: info.key }, 'control');
      if ((await c.request('ping')).ok) {
        got = { info, c };
        return true;
      }
      c.close();
    } catch {
      // Not up yet.
    }
    return false;
  });
  t.after(() => got!.c.close());
  return got!;
}

/** Start a session; record its process group for the cleanup; return its ids. */
async function startSession(sb: Sandbox, c: HostClient, beadId: string): Promise<{ sessionId: string; terminalId: string }> {
  const r = await c.request('start', { beadId, mode: 'work', cwd: sb.cwd });
  assert.equal(r.ok, true, JSON.stringify(r));
  const sessionId = r.sessionId as string;
  const e = readJournal(journalFile(sb.configDir)).find((x) => x.sessionId === sessionId);
  if (e) sb.groups.add(e.pgid ?? e.pid);
  return { sessionId, terminalId: (r.terminal as { id: string }).id };
}

/** Collect a terminal's output until `pattern` shows. */
async function outputUntil(t: TestContext, c: HostClient, terminalId: string, pattern: RegExp): Promise<string> {
  let text = '';
  const s = await c.stream(terminalId, { onData: (b) => (text += b.toString('utf8')) });
  t.after(() => s.close());
  await until(() => pattern.test(text));
  return text;
}

/** Whether `pid` has ended (gone, or a zombie waiting for its reaper). */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    return /^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return true;
  }
}

test('DEFAULT_IDLE_MS is 10 s', () => {
  assert.equal(DEFAULT_IDLE_MS, 10_000);
});

test('bad args print the usage and exit 2', async () => {
  const env = { ...baseEnv(), STRAND_CONFIG_DIR: tmpDir('strand-hcfg-') };
  for (const args of [[], ['--config-dir', 'relative', '--root', '/x'], ['--config-dir', '/x'], ['--config-dir', '/x', '--root', '/y', '--idle-ms', '-1']]) {
    const r = await runWith(process.execPath, [MAIN, ...args], { env });
    assert.equal(r.code, 2, JSON.stringify(args));
    assert.match(r.stderr, /usage/i);
  }
});

test('the log appends timed lines, rotates past its limit to one old copy, and never throws', () => {
  const dir = tmpDir('strand-hlog-');
  const file = join(dir, 'host.log');
  const log = createLog(file, { maxBytes: 100 });
  log('one');
  assert.match(readFileSync(file, 'utf8'), /^\d{4}-\d\d-\d\dT\S+Z one\n$/);
  for (let i = 0; i < 10; i++) log(`line ${i} ${'x'.repeat(20)}`);
  assert.ok(existsSync(`${file}.1`));
  assert.ok(statSync(file).size <= 100 + 60);
  assert.ok(!readdirSync(dir).includes('host.log.2'));
  log('two\nlines');
  assert.match(readFileSync(file, 'utf8'), /two lines\n$/);
  const broken = createLog(join(dir, 'missing', 'deeper', 'host.log'));
  broken('dropped');
});

test('a host comes up, writes a valid host.json and runs a session over the protocol', async (t) => {
  const sb = sandbox(t);
  startHost(sb, 5000);
  const { info, c } = await waitUp(t, sb);
  assert.equal(info.protocol, 1);
  assert.equal(info.version, strandVersion());
  assert.match(info.key, /^[0-9a-f]{64}$/);
  assert.match(info.id, /^[0-9a-f]{32}$/);
  if (posix) assert.equal(statSync(hostFile(sb.configDir)).mode & 0o777, 0o600);
  assert.equal((await c.request('ping')).hostId, info.id);
  const { sessionId, terminalId } = await startSession(sb, c, 'b-1');
  const out = await outputUntil(t, c, terminalId, /READY/);
  assert.ok(out.includes(`ARGV ${JSON.stringify(['work', 'b-1', '--session-id', sessionId])}`), out);
  assert.ok(out.includes('ENV STRAND_HOST_PIPE=set STRAND_HOST_ID=set STRAND_SESSION_TOKEN=set'), out);
  const entries = readJournal(journalFile(sb.configDir));
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.hostId, info.id);
  assert.equal(entries[0]!.sessionId, sessionId);
  assert.equal(entries[0]!.beadId, 'b-1');
  assert.equal(entries[0]!.trackerDir, sb.trackerDir);
  if (posix) assert.equal(entries[0]!.pgid, entries[0]!.pid);
  else assert.equal(entries[0]!.pgid, undefined);
});

test('the host exits --idle-ms after its last session ends, removes its files and logs no session output', async (t) => {
  const sb = sandbox(t);
  const h = startHost(sb, 300);
  const { info, c } = await waitUp(t, sb);
  const { sessionId, terminalId } = await startSession(sb, c, 'b-1');
  await outputUntil(t, c, terminalId, /READY/);
  assert.equal(h.exited(), false);
  assert.equal((await c.request('stop', { terminalId })).ok, true);
  const r = await within(h.done, 5000);
  assert.ok(r, 'the host did not exit');
  assert.equal(r.code, 0, r.stderr);
  assert.equal(existsSync(hostFile(sb.configDir)), false);
  if (posix) assert.equal(existsSync(sb.pipe), false);
  assert.deepEqual(readJournal(journalFile(sb.configDir)), []);
  const log = readFileSync(logFile(sb.configDir), 'utf8');
  assert.match(log, /started host/);
  assert.match(log, new RegExp(`ended session ${sessionId} of bead b-1`));
  assert.match(log, /stopping: idle/);
  assert.match(log, / exit\n$/);
  assert.ok(!log.includes(MARKER));
  assert.ok(!log.includes(info.key));
});

test('a start inside the idle grace reuses the running host', async (t) => {
  const sb = sandbox(t);
  const h = startHost(sb, 1500);
  const { info, c } = await waitUp(t, sb);
  const { terminalId } = await startSession(sb, c, 'b-1');
  await c.request('stop', { terminalId });
  await until(async () => ((await c.request('list')).terminals as { exited?: unknown }[]).every((x) => x.exited));
  await sleep(300);
  await startSession(sb, c, 'b-2');
  assert.equal((await c.request('ping')).hostId, info.id);
  await sleep(1700);
  assert.equal(h.exited(), false);
  assert.equal(readHostFile(hostFile(sb.configDir))?.pid, info.pid);
});

test('the host has no listening TCP socket', { skip: process.platform !== 'linux' }, async (t) => {
  const sb = sandbox(t);
  startHost(sb, 5000);
  const { info, c } = await waitUp(t, sb);
  await startSession(sb, c, 'b-1');
  const inodes = new Set<string>();
  for (const fd of readdirSync(`/proc/${info.pid}/fd`)) {
    try {
      const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${info.pid}/fd/${fd}`));
      if (m) inodes.add(m[1]!);
    } catch {
      // Closed meanwhile.
    }
  }
  assert.ok(inodes.size > 0, 'the host holds no socket at all');
  for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let rows: string[];
    try {
      rows = readFileSync(table, 'utf8').trim().split('\n').slice(1);
    } catch {
      continue;
    }
    for (const row of rows) {
      const cols = row.trim().split(/\s+/);
      if (cols[3] === '0A') assert.ok(!inodes.has(cols[9]!), `the host listens on TCP: ${row}`);
    }
  }
});

test('a second host on the same config exits 0 and the first still answers', async (t) => {
  const sb = sandbox(t);
  startHost(sb, 10_000);
  const { info, c } = await waitUp(t, sb);
  const second = startHost(sb, 10_000);
  const r = await within(second.done, 8000);
  assert.ok(r, 'the second host did not exit');
  assert.equal(r.code, 0, r.stderr);
  assert.equal((await c.request('ping')).hostId, info.id);
  assert.equal(readHostFile(hostFile(sb.configDir))?.pid, info.pid);
  assert.match(readFileSync(logFile(sb.configDir), 'utf8'), /already running/);
});

test('a stale socket file left by a killed listener is replaced', { skip: !posix }, async (t) => {
  const sb = sandbox(t);
  mkdirSync(join(sb.pipe, '..'), { recursive: true, mode: 0o700 });
  const code = `require('net').createServer().listen(${JSON.stringify(sb.pipe)}, () => process.kill(process.pid, 'SIGKILL'))`;
  await runWith(process.execPath, ['-e', code], { env: sb.env });
  assert.ok(existsSync(sb.pipe), 'no stale socket was left');
  startHost(sb, 5000);
  const { info, c } = await waitUp(t, sb);
  assert.equal((await c.request('ping')).hostId, info.id);
  assert.match(readFileSync(logFile(sb.configDir), 'utf8'), /stale socket/);
});

test('a new host sweeps a SIGKILLed host: ends its index entry and kills its session before it answers', { skip: !posix }, async (t) => {
  const sb = sandbox(t, { ignoreHup: true });
  const first = startHost(sb, 60_000);
  const old = await waitUp(t, sb);
  const { sessionId, terminalId } = await startSession(sb, old.c, 'b-1');
  await outputUntil(t, old.c, terminalId, /READY/);
  recordStart(sb.trackerDir, { sessionId, beadId: 'b-1', host: old.info.id });
  const entry = readJournal(journalFile(sb.configDir)).find((e) => e.sessionId === sessionId)!;
  assert.ok(entry.pgid);
  old.c.close();
  process.kill(old.info.pid, 'SIGKILL');
  await first.done;
  await sleep(300);
  assert.equal(gone(entry.pgid!), false, 'the SIGHUP-ignoring child should outlive its host');

  startHost(sb, 5000);
  const now = await waitUp(t, sb, old.info.pid);
  assert.notEqual(now.info.id, old.info.id);
  assert.ok(sessionsFor(sb.trackerDir, 'b-1')[0]!.endedAt, 'the index entry was not ended');
  await until(() => gone(entry.pgid!), 1000);
  assert.ok(!readJournal(journalFile(sb.configDir)).some((e) => e.hostId === old.info.id));
  assert.match(readFileSync(logFile(sb.configDir), 'utf8'), /killed process group/);
});

/** A host with a SIGHUP-ignoring session, sent SIGTERM; resolves once the host is stopping. */
async function stoppingHost(t: TestContext) {
  const sb = sandbox(t, { ignoreHup: true });
  const h = startHost(sb, 60_000);
  const { info, c } = await waitUp(t, sb);
  const { sessionId, terminalId } = await startSession(sb, c, 'b-1');
  await outputUntil(t, c, terminalId, /READY/);
  const entry = readJournal(journalFile(sb.configDir)).find((e) => e.sessionId === sessionId)!;
  process.kill(info.pid, 'SIGTERM');
  await until(() => /stopping: SIGTERM/.test(readFileSync(logFile(sb.configDir), 'utf8')));
  return { sb, h, info, c, sessionId, entry };
}

test('a stopping host refuses a start and spawns nothing', { skip: !posix }, async (t) => {
  const { sb, h, c } = await stoppingHost(t);
  const r = await c.request('start', { beadId: 'b-2', mode: 'work', cwd: sb.cwd });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /stopping/);
  assert.equal(h.exited(), false, 'the host should still be settling');
  const r2 = await within(h.done, 5000);
  assert.equal(r2?.code, 0);
  const log = readFileSync(logFile(sb.configDir), 'utf8');
  assert.ok(!/started terminal .* for b-2/.test(log), log);
  assert.ok(!readJournal(journalFile(sb.configDir)).some((e) => e.beadId === 'b-2'));
});

test('a session that survives a stop stays in the journal and the next host kills it', { skip: !posix }, async (t) => {
  const { sb, h, info, sessionId, entry } = await stoppingHost(t);
  const r = await within(h.done, 5000);
  assert.equal(r?.code, 0);
  assert.equal(gone(entry.pgid!), false, 'the SIGHUP-ignoring child should survive the stop');
  const kept = readJournal(journalFile(sb.configDir));
  assert.deepEqual(kept.map((e) => [e.hostId, e.sessionId]), [[info.id, sessionId]]);
  assert.equal(existsSync(hostFile(sb.configDir)), false);
  startHost(sb, 5000);
  await waitUp(t, sb, info.pid);
  await until(() => gone(entry.pgid!), 1000);
  assert.ok(!readJournal(journalFile(sb.configDir)).some((e) => e.hostId === info.id));
});

test('a host started through a symlinked root comes up', { skip: !posix }, async (t) => {
  const sb = sandbox(t);
  const link = join(tmpDir('strand-hlink-'), 'strand');
  symlinkSync(REPO, link);
  startHost(sb, 5000, join(link, 'src', 'host', 'run.ts'));
  const { info, c } = await waitUp(t, sb);
  assert.equal((await c.request('ping')).hostId, info.id);
});

test('a new host never sweeps the sessions of a host whose host.json pid is alive', async (t) => {
  const sb = sandbox(t);
  // A host started with another environment: alive, named in host.json, listening somewhere else.
  let pid = 0;
  void runWith(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: sb.env, onSpawn: (p) => (pid = p) });
  sb.pids.add(pid);
  const otherId = 'd'.repeat(32);
  const sessionId = '0123abcd-0123-4abc-8def-0123456789ab';
  ensurePrivateDir(runDir(sb.configDir));
  writeHostFile(hostFile(sb.configDir), { protocol: 1, version: strandVersion(), pid, key: 'e'.repeat(64), id: otherId, startedAt: new Date().toISOString() });
  const entry = { hostId: otherId, sessionId, beadId: 'b-1', startedAt: new Date().toISOString(), trackerDir: sb.trackerDir, pid };
  writeJournal(journalFile(sb.configDir), [entry]);
  recordStart(sb.trackerDir, { sessionId, beadId: 'b-1', host: otherId });

  startHost(sb, 5000);
  const now = await waitUp(t, sb, pid);
  assert.notEqual(now.info.id, otherId);
  assert.equal(sessionsFor(sb.trackerDir, 'b-1')[0]!.endedAt, undefined, 'the session of the live host was ended');
  assert.deepEqual(readJournal(journalFile(sb.configDir)).map((e) => e.sessionId), [sessionId]);
  assert.match(readFileSync(logFile(sb.configDir), 'utf8'), new RegExp(`host ${otherId} .*alive`));
});

/** The sandbox seen from another environment: the same config, another XDG_RUNTIME_DIR, so another socket. */
function otherRuntime(sb: Sandbox): Sandbox {
  const env = { ...sb.env, XDG_RUNTIME_DIR: tmpDir('strand-hrt-') };
  return { ...sb, env, pipe: pipePath({ platform: process.platform, env, configDir: sb.configDir, user: userInfo().username }) };
}

test('two hosts on one config with different XDG_RUNTIME_DIR keep each other\'s journal entries, and a third sweeps neither', { skip: !posix }, async (t) => {
  const sbA = sandbox(t, { ignoreHup: true });
  startHost(sbA, 60_000);
  const a = await waitUp(t, sbA);
  const sbB = otherRuntime(sbA);
  assert.notEqual(sbB.pipe, sbA.pipe);
  startHost(sbB, 60_000);
  const b = await waitUp(t, sbB, a.info.pid);
  assert.notEqual(b.info.id, a.info.id);

  const sa = await startSession(sbA, a.c, 'b-1');
  const sb2 = await startSession(sbB, b.c, 'b-2');
  // A writes again after B: B's entry must survive it.
  const sa2 = await startSession(sbA, a.c, 'b-3');
  for (const [s, bead, host] of [[sa, 'b-1', a], [sb2, 'b-2', b], [sa2, 'b-3', a]] as const) {
    recordStart(sbA.trackerDir, { sessionId: s.sessionId, beadId: bead, host: host.info.id });
  }
  const sessions = () => readJournal(journalFile(sbA.configDir)).map((e) => e.sessionId).sort();
  const want = [sa.sessionId, sb2.sessionId, sa2.sessionId].sort();
  await until(() => sessions().join() === want.join());
  const entries = readJournal(journalFile(sbA.configDir));

  // A third host from a third environment: host.json names B only, so A is known only from the journal.
  assert.equal(readHostFile(hostFile(sbA.configDir))!.id, b.info.id);
  const sbC = otherRuntime(sbA);
  startHost(sbC, 5000);
  const c = await waitUp(t, sbC, b.info.pid);
  assert.notEqual(c.info.id, a.info.id);
  for (const bead of ['b-1', 'b-2', 'b-3']) assert.equal(sessionsFor(sbA.trackerDir, bead)[0]!.endedAt, undefined, `the session of ${bead} was ended`);
  for (const e of entries) assert.equal(gone(e.pgid!), false, `the session ${e.sessionId} was killed`);
  assert.deepEqual(sessions(), want);
  assert.match(readFileSync(logFile(sbA.configDir), 'utf8'), new RegExp(`host ${a.info.id} recorded in the journal is alive`));
});

test('End host waits 10 s for the sessions by default, and the host exits 15 s after end at the latest', () => {
  assert.equal(DEFAULT_END_GRACE_MS, 10_000);
  assert.equal(DEFAULT_END_LIMIT_MS, 15_000);
  const dir = tmpDir('strand-hargs-');
  const base = ['--config-dir', dir, '--root', dir];
  const d = parseArgs(base);
  assert.ok(!('error' in d));
  assert.equal(d.graceMs, DEFAULT_END_GRACE_MS);
  assert.equal(d.endLimitMs, DEFAULT_END_LIMIT_MS);
  const set = parseArgs([...base, '--grace-ms', '250', '--end-limit-ms', '900']);
  assert.ok(!('error' in set));
  assert.deepEqual([set.graceMs, set.endLimitMs], [250, 900]);
  for (const bad of [['--grace-ms', 'x'], ['--end-limit-ms', '-1'], ['--grace-ms', '1', '--grace-ms', '2']]) {
    assert.ok('error' in parseArgs([...base, ...bad]), JSON.stringify(bad));
  }
});

/** Start a stubborn session and record it in the index; its child's pid joins the cleanup. */
async function stubbornSession(t: TestContext, sb: Sandbox, c: HostClient, info: HostInfo, beadId: string) {
  const s = await startSession(sb, c, beadId);
  const out = await outputUntil(t, c, s.terminalId, /CHILD \d+[\s\S]*READY/);
  sb.pids.add(Number(/CHILD (\d+)/.exec(out)![1]));
  recordStart(sb.trackerDir, { sessionId: s.sessionId, beadId, host: info.id });
  return s;
}

test('End host asks each session to stop, records each end, answers {ended, killed}, removes host.json and exits 0', async (t) => {
  const sb = sandbox(t);
  const h = startHost(sb, 60_000, MAIN, ['--grace-ms', '5000', '--end-limit-ms', '8000']);
  const { info, c } = await waitUp(t, sb);
  for (const beadId of ['b-1', 'b-2']) {
    const s = await startSession(sb, c, beadId);
    await outputUntil(t, c, s.terminalId, /READY/);
    recordStart(sb.trackerDir, { sessionId: s.sessionId, beadId, host: info.id });
  }
  const r = await c.request('end', {}, 10_000);
  assert.deepEqual([r.ok, r.ended, r.killed], [true, 2, 0], JSON.stringify(r));
  const done = await within(h.done, 5000);
  assert.ok(done, 'the host did not exit');
  assert.equal(done.code, 0, done.stderr);
  assert.equal(existsSync(hostFile(sb.configDir)), false);
  for (const beadId of ['b-1', 'b-2']) assert.ok(sessionsFor(sb.trackerDir, beadId)[0]!.endedAt, `the end of ${beadId} was not recorded`);
  const log = readFileSync(logFile(sb.configDir), 'utf8');
  assert.match(log, /ending the host on request/);
  assert.match(log, /ended 2 session\(s\), killed 0/);
});

/**
 * Ask the host to end. When the request fails (the connection closed before the answer), the failure carries how
 * the host exited and its log, which says why it stopped.
 */
async function endOrExplain(sb: Sandbox, h: Host, c: HostClient) {
  try {
    return await c.request('end', {}, 10_000);
  } catch (e) {
    const done = await within(h.done, 5000);
    let log = '';
    try {
      log = readFileSync(logFile(sb.configDir), 'utf8');
    } catch {
      // No log: the host never started one.
    }
    const exit = done ? `exited ${done.code}, stderr: ${done.stderr || '(none)'}` : 'still running';
    throw new Error(`end failed: ${(e as Error).message}; the host ${exit}; its log:\n${log}`, { cause: e });
  }
}

for (const [layers, what] of [[0, 'at its prompt'], [2, 'in a running turn with a dialog open']] as const) test(`End host on Windows presses Ctrl+C until a session ${what} quits by itself within the grace, and kills none`, { skip: posix }, async (t) => {
  const sb = sandbox(t, { quitLayers: layers });
  const h = startHost(sb, 60_000, MAIN, ['--grace-ms', '5000', '--end-limit-ms', '8000']);
  const { info, c } = await waitUp(t, sb);
  const ids: string[] = [];
  for (const beadId of ['b-1', 'b-2']) {
    const s = await startSession(sb, c, beadId);
    await outputUntil(t, c, s.terminalId, /READY/);
    recordStart(sb.trackerDir, { sessionId: s.sessionId, beadId, host: info.id });
    ids.push(s.sessionId);
  }
  const r = await endOrExplain(sb, h, c);
  assert.deepEqual([r.ok, r.ended, r.killed], [true, 2, 0], JSON.stringify(r));
  for (const id of ids) assert.ok(existsSync(join(sb.cwd, `quit-${id}`)), `session ${id} was killed before it could clean up`);
  const done = await within(h.done, 5000);
  assert.ok(done, 'the host did not exit');
  for (const beadId of ['b-1', 'b-2']) assert.ok(sessionsFor(sb.trackerDir, beadId)[0]!.endedAt, `the end of ${beadId} was not recorded`);
});

test('End host refuses starts, kills a session that ignores every signal with its tree after the grace, and leaves no process', async (t) => {
  const sb = sandbox(t, { stubborn: true });
  const h = startHost(sb, 60_000, MAIN, ['--grace-ms', '1500', '--end-limit-ms', '8000']);
  const { info, c } = await waitUp(t, sb);
  const s = await stubbornSession(t, sb, c, info, 'b-1');
  const before = await processesNaming([s.sessionId]);
  assert.ok(before.length >= 2, `the session and its child should name the session id: ${before.join('\n')}`);

  const ending = c.request('end', {}, 10_000);
  const refused = await c.request('start', { beadId: 'b-2', mode: 'work', cwd: sb.cwd });
  assert.equal(refused.code, 'stopping', JSON.stringify(refused));
  const r = await ending;
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.ended, 1);
  // On win32 closing the pseudoconsole already ends every process attached to it, so the grace may see it go.
  if (posix) assert.equal(r.killed, 1);
  const done = await within(h.done, 5000);
  assert.ok(done, 'the host did not exit');
  assert.equal(done.code, 0, done.stderr);
  assert.ok(sessionsFor(sb.trackerDir, 'b-1')[0]!.endedAt, 'the end was not recorded');
  assert.equal(existsSync(hostFile(sb.configDir)), false);
  let left: string[] = [];
  await until(async () => (left = await processesNaming([s.sessionId, sb.root])).length === 0, 5000).catch(() => {});
  assert.deepEqual(left, [], 'processes left running');
});

test('the host exits at its hard limit after end, even when a session ignores every signal and the grace is longer', async (t) => {
  const sb = sandbox(t, { stubborn: true });
  const h = startHost(sb, 60_000, MAIN, ['--grace-ms', '30000', '--end-limit-ms', '1000']);
  const { info, c } = await waitUp(t, sb);
  const s = await stubbornSession(t, sb, c, info, 'b-1');
  const sent = Date.now();
  void c.request('end', {}, 10_000).catch(() => undefined);
  const done = await within(h.done, 5000);
  assert.ok(done, 'the host did not exit');
  assert.equal(done.code, 0, done.stderr);
  assert.ok(Date.now() - sent < 4000, `the host took ${Date.now() - sent} ms to exit`);
  assert.equal(existsSync(hostFile(sb.configDir)), false);
  // On win32 closing the pseudoconsole terminates every process attached to it, so no session lasts that long.
  if (posix) assert.match(readFileSync(logFile(sb.configDir), 'utf8'), /hard limit/);
  let left: string[] = [];
  await until(async () => (left = await processesNaming([s.sessionId, sb.root])).length === 0, 5000).catch(() => {});
  assert.deepEqual(left, [], 'processes left running');
});
