import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cmdlineOf, readJournal, sweep, writeJournal, type JournalEntry } from '../src/host/journal.ts';
import { liveSessions, recordStart, sessionsFor } from '../src/core/sessions.ts';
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
  const base: Parameters<typeof sweep>[0] = {
    entries: [],
    platform: 'linux',
    alive: () => true,
    cmdline: () => undefined,
    ownPgid: 999,
    killGroup: (g) => void killed.push(g),
    endSession: () => {},
    log: (m) => void log.push(m),
  };
  return { o: { ...base, ...over }, log, killed };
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

test('sweep on win32 kills nothing and logs a surviving process', async () => {
  const w = deps({ entries: [entry('/t')], platform: 'win32', cmdline: () => SID });
  await sweep(w.o);
  assert.deepEqual(w.killed, []);
  assert.equal(w.log.length, 1);
  assert.match(w.log[0]!, new RegExp(SID));
  const gone = deps({ entries: [entry('/t')], platform: 'win32', alive: () => false });
  await sweep(gone.o);
  assert.deepEqual(gone.log, []);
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

test('cmdlineOf reads a live process on linux and gives undefined for a dead pid or another platform', async () => {
  if (process.platform === 'linux') assert.match((await cmdlineOf(process.pid, 'linux'))!, /node/);
  assert.equal(await cmdlineOf(2 ** 22 + 12345, process.platform), undefined);
  assert.equal(await cmdlineOf(process.pid, 'win32'), undefined);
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
  const base = { ownPgid: process.pid + 1, platform: process.platform, alive: (p: number) => { try { process.kill(p, 0); return true; } catch { return false; } }, cmdline: (p: number) => cmdlineOf(p, process.platform), killGroup: (g: number) => process.kill(-g, 'SIGKILL'), endSession: () => {}, log: (m: string) => void log.push(m) };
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
