import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  cmdlineOf,
  liveHost,
  readJournal,
  readJournalFile,
  recordHost,
  releaseHost,
  sweep,
  sweepDeadHosts,
  updateJournal,
  writeJournal,
  type JournalEntry,
} from '../src/host/journal.ts';
import { journalFile } from '../src/host/paths.ts';
import { liveSessions, managerFor, recordManagerStart, recordStart, sessionsFor } from '../src/core/sessions.ts';
import { endTerminalSession } from '../src/core/sessions.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

const posix = process.platform !== 'win32';
const H1 = '11'.repeat(16);
const H2 = '22'.repeat(16);
const SID = '11111111-2222-3333-4444-555555555555';
const SID2 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function entry(tracker: string, o: Partial<JournalEntry> = {}): JournalEntry {
  return { hostId: H1, sessionId: SID, beadId: 'bd-1', startedAt: '2026-01-01T00:00:00.000Z', trackerDir: tracker, pid: 4242, pgid: 4242, ...o };
}

test('writeJournal then readJournal round-trips, and the file is user-only on POSIX', () => {
  const dir = tmpDir('strand-journal-');
  const file = join(dir, 'run', 'host-sessions.json');
  const e = entry(dir);
  writeJournal(file, [e, { ...e, sessionId: SID2, pgid: undefined }]);
  const { pgid: _gone, ...noGroup } = e;
  assert.deepEqual(readJournal(file), [e, { ...noGroup, sessionId: SID2 }]);
  if (posix) assert.equal(statSync(file).mode & 0o777, 0o600);
});

test('readJournal gives [] for a missing or malformed file and drops malformed entries', () => {
  const dir = tmpDir('strand-journal-');
  const file = join(dir, 'j.json');
  assert.deepEqual(readJournal(file), []);
  writeFileSync(file, 'not json');
  assert.deepEqual(readJournal(file), []);
  writeFileSync(file, JSON.stringify({ entries: 5 }));
  assert.deepEqual(readJournal(file), []);
  const good = entry(dir);
  const bad = [
    { ...good, hostId: 'zz' },
    { ...good, sessionId: '../x' },
    { ...good, beadId: 'a/b' },
    { ...good, trackerDir: 'relative' },
    { ...good, pid: 0 },
    { ...good, pid: 1.5 },
    'x',
    null,
  ];
  writeFileSync(file, JSON.stringify({ entries: [...bad, good] }));
  assert.deepEqual(readJournal(file), [good]);
});

function deps(over: Partial<Parameters<typeof sweep>[0]> = {}) {
  const log: string[] = [];
  const killed: number[] = [];
  const trees: number[] = [];
  const base: Parameters<typeof sweep>[0] = {
    entries: [],
    platform: 'linux',
    alive: () => true,
    cmdline: () => undefined,
    ownPgid: 999,
    killGroup: (g) => void killed.push(g),
    killTree: (p) => void trees.push(p),
    endSession: () => {},
    log: (m) => void log.push(m),
  };
  return { o: { ...base, ...over }, log, killed, trees };
}

test('sweep ends each entry, keeps the ones of keepHostId and returns them', async () => {
  const ended: string[] = [];
  const e1 = entry('/t', { hostId: H1 });
  const e2 = entry('/t', { hostId: H2, sessionId: SID2 });
  const { o } = deps({ entries: [e1, e2], keepHostId: H2, endSession: (e) => void ended.push(e.sessionId) });
  assert.deepEqual(await sweep(o), [e2]);
  assert.deepEqual(ended, [SID]);
});

test('sweep ends the index entry and its /clear successor', async () => {
  const tracker = tmpDir('strand-sweep-');
  recordStart(tracker, { sessionId: SID, beadId: 'bd-1' });
  recordStart(tracker, { sessionId: SID2, beadId: 'bd-1', replaces: SID });
  const e = entry(tracker, { startedAt: '2000-01-01T00:00:00.000Z' });
  const { o } = deps({
    entries: [e],
    endSession: (x) => void endTerminalSession(x.trackerDir, { beadId: x.beadId, sessionId: x.sessionId, startedAt: x.startedAt }),
  });
  await sweep(o);
  assert.deepEqual(liveSessions(tracker), []);
  assert.ok(sessionsFor(tracker, 'bd-1').every((s) => s.endedAt));
});

test('sweep kills a group only when the leader is alive and its cmdline names the session id', async () => {
  const e = entry('/t', { pgid: 777 });
  const a = deps({ entries: [e], cmdline: () => `node claude --session-id ${SID}` });
  await sweep(a.o);
  assert.deepEqual(a.killed, [777]);
  const b = deps({ entries: [e], cmdline: () => 'vim notes.txt' });
  await sweep(b.o);
  assert.deepEqual(b.killed, []);
  const c = deps({ entries: [e], cmdline: () => undefined });
  await sweep(c.o);
  assert.deepEqual(c.killed, []);
  const d = deps({ entries: [e], alive: () => false, cmdline: () => SID });
  await sweep(d.o);
  assert.deepEqual(d.killed, []);
  const f = deps({ entries: [{ ...e, pgid: undefined }], cmdline: () => SID });
  await sweep(f.o);
  assert.deepEqual(f.killed, []);
});

test('sweep on win32 kills a surviving process and its tree when its command line names the session, and spares a reused pid', async () => {
  const w = deps({ entries: [entry('/t')], platform: 'win32', cmdline: () => `node strand.ts work bd-1 ${SID}` });
  await sweep(w.o);
  assert.deepEqual(w.killed, [], 'no process groups on win32');
  assert.deepEqual(w.trees, [entry('/t').pid]);
  assert.match(w.log.join('\n'), new RegExp(`${SID}.*killed process`));
  const reused = deps({ entries: [entry('/t')], platform: 'win32', cmdline: () => 'notepad.exe' });
  await sweep(reused.o);
  assert.deepEqual(reused.trees, []);
  assert.match(reused.log.join('\n'), /left alone/);
  const gone = deps({ entries: [entry('/t')], platform: 'win32', alive: () => false });
  await sweep(gone.o);
  assert.deepEqual([gone.log, gone.trees], [[], []]);
});

test('one failing entry is logged and does not stop the others', async () => {
  const ended: string[] = [];
  const { o, log } = deps({
    entries: [entry('/t'), entry('/t', { sessionId: SID2 })],
    endSession: (e) => {
      if (e.sessionId === SID) throw new Error('boom');
      ended.push(e.sessionId);
    },
  });
  await sweep(o);
  assert.deepEqual(ended, [SID2]);
  assert.match(log.join('\n'), /boom/);
});

test('cmdlineOf reads a live process on linux and win32 and gives undefined for a dead pid', async () => {
  if (process.platform === 'linux' || process.platform === 'win32') assert.match((await cmdlineOf(process.pid, process.platform))!, /node/);
  assert.equal(await cmdlineOf(2 ** 22 + 12345, process.platform), undefined);
});

type Child = { pid: number; done: Promise<{ signal: NodeJS.Signals | null }>; over: () => boolean };

/** An inert node process leading its own process group, with `argv` in its command line; killed when the test ends. */
function child(t: { after: (f: () => void) => void }, ...argv: string[]): Child {
  let pid = 0;
  let over = false;
  const done = runWith(process.execPath, ['-e', 'setInterval(()=>{},1000)', ...argv], { env: baseEnv(), detached: true, onSpawn: (p) => (pid = p) });
  void done.then(() => (over = true));
  t.after(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // already gone
    }
  });
  return { pid, done, over: () => over };
}

test('sweep with the real wiring kills the group named by the session id and spares a reused pid', { skip: !posix }, async (t) => {
  const mine = child(t, SID);
  const other = child(t, 'unrelated');
  await new Promise((r) => setTimeout(r, 300));
  const log: string[] = [];
  const base = { ownPgid: process.pid + 1, platform: process.platform, alive: (p: number) => { try { process.kill(p, 0); return true; } catch { return false; } }, cmdline: (p: number) => cmdlineOf(p, process.platform), killGroup: (g: number) => process.kill(-g, 'SIGKILL'), killTree: () => {}, endSession: () => {}, log: (m: string) => void log.push(m) };
  await sweep({ ...base, entries: [entry('/t', { pid: other.pid, pgid: other.pid })] });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(other.over(), false, 'a reused pid was killed');
  await sweep({ ...base, entries: [entry('/t', { pid: mine.pid, pgid: mine.pid })] });
  assert.equal((await mine.done).signal, 'SIGKILL');
});

test('sweep never kills pgid 1 or below, or its own group, even when the cmdline names the session', async () => {
  for (const pgid of [1, 999]) {
    const x = deps({ entries: [entry('/t', { pgid })], cmdline: () => SID });
    await sweep(x.o);
    assert.deepEqual(x.killed, [], String(pgid));
    assert.match(x.log.join('\n'), /refus|skip/i, String(pgid));
  }
});

test('a failing endSession does not stop the kill, and a failing kill is logged', async () => {
  const a = deps({ entries: [entry('/t', { pgid: 777 })], cmdline: () => SID, endSession: () => { throw new Error('boom'); } });
  await sweep(a.o);
  assert.deepEqual(a.killed, [777]);
  assert.match(a.log.join('\n'), /boom/);
  const b = deps({ entries: [entry('/t', { pgid: 777 })], cmdline: () => SID, killGroup: () => { throw new Error('nokill'); } });
  await sweep(b.o);
  assert.match(b.log.join('\n'), /nokill/);
});

const HA = { id: 'aa'.repeat(16), pid: 1111 };
const HB = { id: 'bb'.repeat(16), pid: 2222 };
const SID3 = 'cccccccc-dddd-4eee-8fff-000000000000';

test('recordHost by host A then host B keeps both hosts and their entries; each replaces only its own', () => {
  const dir = tmpDir('strand-journal-');
  const file = join(dir, 'run', 'host-sessions.json');
  const log: string[] = [];
  const a = entry(dir, { hostId: HA.id });
  const b = entry(dir, { hostId: HB.id, sessionId: SID2 });
  recordHost(file, HA, [a], (m) => void log.push(m));
  recordHost(file, HB, [b], (m) => void log.push(m));
  assert.deepEqual(readJournalFile(file), { hosts: [HA, HB], entries: [a, b] });
  const a2 = { ...a, sessionId: SID3 };
  recordHost(file, HA, [a2], (m) => void log.push(m));
  assert.deepEqual(readJournalFile(file), { hosts: [HB, HA], entries: [b, a2] });
  assert.deepEqual(readJournal(file), [b, a2]);
  assert.deepEqual(log, []);
  assert.equal(existsSync(`${file}.lock`), false, 'the lock was left behind');
});

test('releaseHost drops the host record, keeps its survivors and leaves the other host alone', () => {
  const dir = tmpDir('strand-journal-');
  const file = join(dir, 'run', 'host-sessions.json');
  const a = entry(dir, { hostId: HA.id });
  const a2 = entry(dir, { hostId: HA.id, sessionId: SID3 });
  const b = entry(dir, { hostId: HB.id, sessionId: SID2 });
  recordHost(file, HA, [a, a2], () => {});
  recordHost(file, HB, [b], () => {});
  releaseHost(file, HA.id, [a2], () => {});
  assert.deepEqual(readJournalFile(file), { hosts: [HB], entries: [b, a2] });
});

test('a journal without a hosts list reads as before, with no hosts; a malformed host record is dropped', () => {
  const dir = tmpDir('strand-journal-');
  const file = join(dir, 'j.json');
  const e = entry(dir);
  writeFileSync(file, JSON.stringify({ entries: [e] }));
  assert.deepEqual(readJournalFile(file), { hosts: [], entries: [e] });
  writeFileSync(file, JSON.stringify({ hosts: [HA, { id: 'zz', pid: 1 }, { id: HB.id, pid: 0 }, null], entries: [e] }));
  assert.deepEqual(readJournalFile(file).hosts, [HA]);
});

test('updateJournal waits a bounded time for a held lock, then logs and writes anyway', () => {
  const dir = tmpDir('strand-journal-');
  const file = join(dir, 'host-sessions.json');
  const held = JSON.stringify({ pid: process.pid, at: new Date().toISOString(), token: 'other' });
  writeFileSync(`${file}.lock`, held);
  const log: string[] = [];
  const began = Date.now();
  updateJournal(file, (j) => ({ ...j, hosts: [HA] }), (m) => void log.push(m), 200);
  assert.ok(Date.now() - began >= 180, 'it did not wait');
  assert.deepEqual(readJournalFile(file).hosts, [HA]);
  assert.match(log.join('\n'), /lock/);
  assert.equal(readFileSync(`${file}.lock`, 'utf8'), held, 'a lock it did not take was removed');
});

test('updateJournal clears a stale lock of a dead process without waiting it out', async () => {
  const dir = tmpDir('strand-journal-');
  const file = join(dir, 'host-sessions.json');
  const dead = await deadPid();
  writeFileSync(`${file}.lock`, JSON.stringify({ pid: dead, at: new Date().toISOString(), token: 'x' }));
  const log: string[] = [];
  const began = Date.now();
  updateJournal(file, (j) => ({ ...j, hosts: [HB] }), (m) => void log.push(m), 5000);
  assert.ok(Date.now() - began < 2000, 'it waited out a dead lock');
  assert.deepEqual(readJournalFile(file).hosts, [HB]);
  assert.deepEqual(log, []);
  assert.equal(existsSync(`${file}.lock`), false);
});

/** The pid of a process that has exited. */
async function deadPid(): Promise<number> {
  let pid = 0;
  await runWith(process.execPath, ['-e', ''], { env: baseEnv(), onSpawn: (p) => (pid = p) });
  return pid;
}

/** A live node process whose command line carries `argv`; killed when the test ends. */
function liveProcess(t: { after: (f: () => void) => void }, ...argv: string[]): number {
  let pid = 0;
  void runWith(process.execPath, ['-e', 'setInterval(()=>{},1000)', ...argv], { env: baseEnv(), onSpawn: (p) => (pid = p) });
  t.after(() => {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  });
  return pid;
}

/** An environment whose home folders are a temp folder, for `findTranscript`. */
function homeEnv(): NodeJS.ProcessEnv {
  const home = tmpDir('strand-jhome-');
  return { ...baseEnv(), HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData'), XDG_CONFIG_HOME: join(home, '.config') };
}

test('liveHost: alive on win32; on linux and darwin only when the command line is a strand host', async () => {
  const host = '/opt/strand/src/host/run.ts --config-dir /home/u/.config/strand --root /opt/strand';
  assert.equal(await liveHost(5, 'win32', () => true, () => undefined), true);
  assert.equal(await liveHost(5, 'win32', () => false, () => host), false);
  for (const platform of ['linux', 'darwin'] as const) {
    assert.equal(await liveHost(5, platform, () => true, () => `node ${host}`), true, platform);
    assert.equal(await liveHost(5, platform, () => true, () => 'vim notes.txt'), false, platform);
    assert.equal(await liveHost(5, platform, () => true, () => 'node /x/src/host/run.ts.bak'), false, platform);
    assert.equal(await liveHost(5, platform, () => true, () => undefined), false, platform);
    assert.equal(await liveHost(5, platform, () => false, () => `node ${host}`), false, platform);
  }
});

test('sweepDeadHosts keeps a live host not named in host.json, kills nothing of it, and sweeps a dead host', async (t) => {
  const dir = tmpDir('strand-journal-');
  const tracker = tmpDir('strand-jtrk-');
  // A live host recorded in the journal; host.json is absent, so only the journal names it.
  const livePid = liveProcess(t, join(dir, 'src', 'host', 'run.ts'), '--config-dir', dir);
  const dead = await deadPid();
  await new Promise((r) => setTimeout(r, 300));
  const live = { id: HA.id, pid: livePid };
  const gone = { id: HB.id, pid: dead };
  const mine = entry(tracker, { hostId: live.id, pid: livePid, pgid: livePid });
  const theirs = entry(tracker, { hostId: gone.id, sessionId: SID2, beadId: 'bd-2', pid: dead, pgid: dead });
  if (!posix) {
    delete mine.pgid;
    delete theirs.pgid;
  }
  recordStart(tracker, { sessionId: mine.sessionId, beadId: 'bd-1', host: live.id });
  recordStart(tracker, { sessionId: theirs.sessionId, beadId: 'bd-2', host: gone.id });
  const file = journalFile(dir);
  recordHost(file, live, [mine], () => {});
  recordHost(file, gone, [theirs], () => {});
  const log: string[] = [];
  await sweepDeadHosts({ dir, keepHostIds: [], log: (m) => void log.push(m), env: homeEnv() });
  assert.equal(sessionsFor(tracker, 'bd-1')[0]!.endedAt, undefined, 'the live host session was ended');
  assert.ok(sessionsFor(tracker, 'bd-2')[0]!.endedAt, 'the dead host session was not ended');
  assert.deepEqual(readJournalFile(file), { hosts: [live], entries: [mine] });
  assert.doesNotThrow(() => process.kill(livePid, 0), 'the live host was killed');
  assert.match(log.join('\n'), new RegExp(`host ${live.id} .*alive`));
});

test('sweepDeadHosts with onlyHostId sweeps that dead host and leaves every other entry and record', async () => {
  const dir = tmpDir('strand-journal-');
  const tracker = tmpDir('strand-jtrk-');
  const dead = await deadPid();
  const a = entry(tracker, { hostId: HA.id, pid: dead });
  const b = entry(tracker, { hostId: HB.id, sessionId: SID2, pid: dead });
  delete a.pgid;
  delete b.pgid;
  const file = journalFile(dir);
  recordHost(file, { id: HA.id, pid: dead }, [a], () => {});
  recordHost(file, { id: HB.id, pid: dead }, [b], () => {});
  await sweepDeadHosts({ dir, onlyHostId: HA.id, log: () => {}, env: homeEnv() });
  assert.deepEqual(readJournalFile(file), { hosts: [{ id: HB.id, pid: dead }], entries: [b] });
});

test('a manager chat in the journal keeps its scope, and a sweep ends its session', async () => {
  const dir = tmpDir('strand-journal-');
  const tracker = tmpDir('strand-jtrk-');
  const file = journalFile(dir);
  const dead = await deadPid();
  recordManagerStart(tracker, { sessionId: SID, scope: 'workspace' });
  const chat = entry(tracker, { beadId: 'chat:workspace', chat: 'workspace', pid: dead, pgid: undefined });
  mkdirSync(join(dir, 'run'), { recursive: true });
  writeJournal(file, [chat, { ...chat, sessionId: SID2, chat: 'sub-e1' }]);
  assert.deepEqual(readJournal(file).map((e) => e.chat), ['workspace'], 'a scope that is not the one named is malformed');
  await sweepDeadHosts({ dir, log: () => {}, env: baseEnv() });
  assert.ok(managerFor(tracker, SID)!.endedAt);
  assert.deepEqual(readJournal(file), []);
});
