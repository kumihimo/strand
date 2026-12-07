import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { basename, join, sep } from 'node:path';
import { Terminals, type PtyProcess, type SpawnPty } from '../src/host/terminals.ts';
import { createHostServer } from '../src/host/server.ts';
import { connectHost, HostSkewError, HostTerminals, type HostClient, type HostStream } from '../src/host/client.ts';
import { clientHandshake, encodeJson, MAX_FRAME } from '../src/host/protocol.ts';
import { tmpDir } from './fixtures/tmp.ts';

const KEY = 'a'.repeat(64);
const HOST_ID = 'b'.repeat(32);
const SID = '0123abcd-0123-4abc-8def-0123456789ab';
const SECRET = 'SECRET-do-not-log';

class FakePty implements PtyProcess {
  pid = 1;
  written: string[] = [];
  sizes: [number, number][] = [];
  killed = 0;
  dataCbs: ((d: string) => void)[] = [];
  exitCbs: ((e: { exitCode: number }) => void)[] = [];
  write(d: string) {
    this.written.push(d);
  }
  resize(c: number, r: number) {
    this.sizes.push([c, r]);
  }
  kill() {
    this.killed++;
  }
  onData(cb: (d: string) => void) {
    this.dataCbs.push(cb);
  }
  onExit(cb: (e: { exitCode: number }) => void) {
    this.exitCbs.push(cb);
  }
  emit(d: string) {
    for (const cb of this.dataCbs) cb(d);
  }
  exit(code: number) {
    for (const cb of [...this.exitCbs]) cb({ exitCode: code });
  }
}

type Started = { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; pty: FakePty };

/** The real manager, with `list` able to throw or to answer more than one frame holds. */
class TestTerminals extends Terminals {
  listThrows = false;
  listHuge = false;
  list() {
    if (this.listThrows) throw new Error('boom');
    if (this.listHuge) return Array.from({ length: 5000 }, (_, i) => ({ id: 'x'.repeat(64), beadId: `b-${i}`, mode: 'work' as const, startedAt: '' }));
    return super.list();
  }
}

/** A real host server on a temp socket (a pipe on Windows) over the real Terminals and a fake spawn. */
async function setup(t: TestContext, o: { maxSessions?: number; logThrowsOn?: RegExp; onEnd?: () => void; end?: () => Promise<{ ended: number; killed: number }>; onEndAnswered?: () => void; protocol?: number; version?: string } = {}) {
  const started: Started[] = [];
  const logs: string[] = [];
  let changed = 0;
  let max = o.maxSessions ?? 4;
  const spawn: SpawnPty = (file, args, opts) => {
    const pty = new FakePty();
    pty.pid = 1000 + started.length;
    started.push({ file, args, cwd: opts.cwd, env: opts.env, pty });
    return pty;
  };
  const terminals = new TestTerminals({ spawn, nodePath: 'NODE', cliPath: 'CLI', maxSessions: 1, env: { PATH: '/bin', CLAUDECODE: '1' } });
  const dir = tmpDir('strand-host-');
  const cwd = tmpDir('strand-repo-');
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\strand-test-${randomBytes(8).toString('hex')}` : join(dir, 'h.sock');
  const host = createHostServer({
    terminals,
    key: KEY,
    hostId: HOST_ID,
    pipe,
    maxSessions: () => max,
    log: (l) => {
      logs.push(l);
      if (o.logThrowsOn?.test(l)) throw new Error('log failed');
    },
    onSessionsChanged: () => changed++,
    // A test's onEnd counts the calls; the host's own would end the sessions.
    onEnd: o.end ?? (o.onEnd && (async () => (o.onEnd!(), { ended: 0, killed: 0 }))),
    onEndAnswered: o.onEndAnswered,
    protocol: o.protocol,
    version: o.version,
  });
  await new Promise<void>((resolve) => host.server.listen(pipe, resolve));
  t.after(() => host.close());
  const connect = async (role = 'control', protocol?: number): Promise<HostClient> => {
    const c = await connectHost(pipe, { key: KEY }, role, { protocol });
    t.after(() => c.close());
    return c;
  };
  const stream = async (c: HostClient, id: string) => {
    const got: Buffer[] = [];
    let exitCode: number | undefined;
    let closed!: () => void;
    const done = new Promise<void>((r) => (closed = r));
    const s: HostStream = await c.stream(id, {
      onData: (b) => got.push(b),
      onExit: (code) => (exitCode = code),
      onClose: () => closed(),
    });
    t.after(() => s.close());
    return { s, done, text: () => Buffer.concat(got).toString('utf8'), bytes: () => Buffer.concat(got).length, exit: () => exitCode };
  };
  return {
    host, terminals, started, logs, pipe, cwd, connect, stream,
    changed: () => changed,
    setMax: (n: number) => (max = n),
  };
}

/** Wait until `cond` holds, polling. */
async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

test('ping answers with pong and the host id', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const r = await c.request('ping');
  assert.equal(r.ok, true);
  assert.equal(r.pong, true);
  assert.equal(r.hostId, HOST_ID);
});

test('a valid start spawns the exact argv and env, with a new token per session', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const r1 = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  assert.equal(r1.ok, true, JSON.stringify(r1));
  const sid1 = r1.sessionId as string;
  assert.match(sid1, /^[0-9a-f-]{36}$/);
  assert.equal((r1.terminal as { beadId: string }).beadId, 'b-1');
  const r2 = await c.request('start', { beadId: 'b-2', mode: 'specify', cwd: h.cwd, cols: 100, rows: 30 });
  assert.equal(r2.ok, true);
  const r3 = await c.request('start', { beadId: 'b-3', mode: 'resume', cwd: h.cwd, sessionId: SID });
  assert.equal(r3.ok, true);
  assert.equal(r3.sessionId, SID);

  assert.equal(h.started.length, 3);
  const [a, b, d] = h.started;
  assert.equal(a!.file, 'NODE');
  assert.deepEqual(a!.args, ['CLI', 'work', 'b-1', '--session-id', sid1]);
  assert.deepEqual(b!.args, ['CLI', 'work', 'b-2', '--session-id', r2.sessionId, '--specify']);
  assert.deepEqual(d!.args, ['CLI', 'work', 'b-3', '--resume', SID]);
  assert.equal(a!.cwd, h.cwd);
  for (const s of h.started) {
    assert.equal(s.env.PATH, '/bin');
    assert.equal(s.env.CLAUDECODE, undefined);
    assert.equal(s.env.STRAND_HOST_PIPE, h.pipe);
    assert.equal(s.env.STRAND_HOST_ID, HOST_ID);
    assert.match(s.env.STRAND_SESSION_TOKEN!, /^[0-9a-f]{64}$/);
  }
  assert.equal(new Set(h.started.map((s) => s.env.STRAND_SESSION_TOKEN)).size, 3);
  assert.equal(h.changed(), 3);
  assert.ok(h.logs.every((l) => !h.started.some((s) => l.includes(s.env.STRAND_SESSION_TOKEN!))));
});

test('a refused start spawns nothing and logs the reason without secrets', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const notDir = join(h.cwd, 'file.txt');
  writeFileSync(notDir, 'x');
  const bad: Record<string, unknown>[] = [
    { beadId: 'b-1', mode: 'work', cwd: h.cwd, token: SECRET },
    { beadId: 'b-1', mode: 'work', cwd: '../' + SECRET },
    { beadId: 'b-1', mode: 'work', cwd: `${h.cwd}${sep}..${sep}${basename(h.cwd)}` },
    { beadId: '-x', mode: 'work', cwd: h.cwd },
    { beadId: 'b-1', mode: 'resume', cwd: h.cwd, sessionId: 'not-a-uuid-' + SECRET },
    { beadId: 'b-1', mode: 'work', cwd: 'repo' },
    { beadId: 'b-1', mode: 'work', cwd: join(h.cwd, 'missing') },
    { beadId: 'b-1', mode: 'work', cwd: notDir },
    { beadId: 'b-1', mode: 'shell', cwd: h.cwd },
    { beadId: 'b-1', mode: 'work', cwd: h.cwd, sessionId: SID },
    { beadId: 'b-1', mode: 'work', cwd: h.cwd, cols: 'wide' },
    { beadId: 1, mode: 'work', cwd: h.cwd },
    { mode: 'work', cwd: h.cwd },
  ];
  for (const body of bad) {
    const r = await c.request('start', body);
    assert.equal(r.ok, false, JSON.stringify(body));
    assert.equal(r.code, 'invalid', JSON.stringify(body));
  }
  assert.equal(h.started.length, 0);
  assert.equal(h.changed(), 0);
  assert.deepEqual(h.logs.filter((l) => l.startsWith('refused start')), [
    'unknown field', 'invalid folder', 'invalid folder', 'invalid bead id', 'invalid session id', 'invalid folder',
    'invalid folder', 'invalid folder', 'invalid mode', 'session id is only for resume', 'bad cols', 'bad bead id', 'missing beadId',
  ].map((reason) => `refused start: ${reason}`));
  for (const l of h.logs) assert.ok(!l.includes(SECRET), l);
});

test('a second start for a bead is busy and one over the limit is limit; the limit is read per start', async (t) => {
  const h = await setup(t, { maxSessions: 1 });
  const c = await h.connect();
  assert.equal((await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd })).ok, true);
  const busy = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  assert.equal(busy.code, 'busy');
  const limit = await c.request('start', { beadId: 'b-2', mode: 'work', cwd: h.cwd });
  assert.equal(limit.code, 'limit');
  h.setMax(2);
  assert.equal((await c.request('start', { beadId: 'b-2', mode: 'work', cwd: h.cwd })).ok, true);
  assert.equal(h.started.length, 2);
});

test('unknown ops, extra keys and unknown terminals are refused with codes', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  assert.equal((await c.request('nope')).code, 'invalid');
  assert.equal((await c.request('ping', { extra: 1 })).code, 'invalid');
  assert.equal((await c.request('list', { extra: 1 })).code, 'invalid');
  assert.equal((await c.request('stop', { terminalId: SID })).code, 'unknown');
  assert.equal((await c.request('write', { terminalId: SID, data: 'x' })).code, 'unknown');
  assert.equal((await c.request('resize', { terminalId: SID, cols: 80, rows: 24 })).code, 'unknown');
  assert.equal((await c.request('resize', { terminalId: SID, cols: 0, rows: 24 })).code, 'invalid');
  assert.equal((await c.request('write', { terminalId: SID, data: 'x'.repeat(64 * 1024 + 1) })).code, 'invalid');
  assert.equal((await c.request('typeLine', { beadId: 'b-1', text: 'y'.repeat(64 * 1024 + 1) })).code, 'invalid');
  assert.equal(h.started.length, 0);
  for (const l of h.logs) assert.ok(!l.includes('xxxx') && !l.includes('yyyy'), l);
});

test('list, write, resize, typeLine and stop reach the terminal', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const r = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  const id = (r.terminal as { id: string }).id;
  const list = await c.request('list');
  assert.deepEqual((list.terminals as { id: string }[]).map((x) => x.id), [id]);
  assert.equal((await c.request('write', { terminalId: id, data: 'hi' })).ok, true);
  assert.equal((await c.request('resize', { terminalId: id, cols: 90, rows: 20 })).ok, true);
  const tl = await c.request('typeLine', { beadId: 'b-1', text: 'hello' });
  assert.equal(tl.count, 1);
  const pty = h.started[0]!.pty;
  assert.deepEqual(pty.written, ['hi', 'hello\r']);
  assert.deepEqual(pty.sizes, [[90, 20]]);
  assert.equal((await c.request('stop', { terminalId: id })).ok, true);
  assert.equal(pty.killed, 1);
});

test('liveSessions names each live session; an exit drops it and reports the change', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const r = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  const live = h.host.liveSessions();
  assert.equal(live.length, 1);
  assert.equal(live[0]!.sessionId, r.sessionId);
  assert.equal(live[0]!.beadId, 'b-1');
  assert.equal(live[0]!.pid, 1000);
  assert.equal(live[0]!.startedAt, (r.terminal as { startedAt: string }).startedAt);
  assert.equal(h.changed(), 1);
  h.started[0]!.pty.exit(0);
  assert.equal(h.host.liveSessions().length, 0);
  assert.equal(h.changed(), 2);
});

test('the session role may list with its token and nothing else; the token dies with the session', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const r = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  const session = r.sessionId as string;
  const token = h.started[0]!.env.STRAND_SESSION_TOKEN!;
  const s = await connectHost(h.pipe, { token, session }, 'session');
  t.after(() => s.close());
  assert.equal((await s.request('list')).ok, true);
  const refused = await s.request('start', { beadId: 'b-2', mode: 'work', cwd: h.cwd });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'invalid');
  assert.equal((await s.request('stop', { terminalId: (r.terminal as { id: string }).id })).ok, false);
  assert.equal(h.started.length, 1);
  assert.equal(h.started[0]!.pty.killed, 0);
  await assert.rejects(connectHost(h.pipe, { token: 'c'.repeat(64), session }, 'session'));
  h.started[0]!.pty.exit(0);
  await assert.rejects(connectHost(h.pipe, { token, session }, 'session'));
});

test('a log that throws after a start still leaves the exit watcher, so the token dies with the session', async (t) => {
  const h = await setup(t, { logThrowsOn: /^started terminal/ });
  const c = await h.connect();
  await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  assert.equal(h.started.length, 1);
  const token = h.started[0]!.env.STRAND_SESSION_TOKEN!;
  const session = /--session-id/.test(h.started[0]!.args.join(' ')) ? h.started[0]!.args[h.started[0]!.args.indexOf('--session-id') + 1]! : '';
  h.started[0]!.pty.exit(0);
  assert.ok(h.logs.some((l) => /terminal .* exited with code 0/.test(l)));
  await assert.rejects(connectHost(h.pipe, { token, session }, 'session'));
});

test('a stream replays the scrollback, then live output, takes input and resize, and ends with the exit code', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const r = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  const id = (r.terminal as { id: string }).id;
  const pty = h.started[0]!.pty;
  pty.emit('before ');
  const v = await h.stream(c, id);
  await until(() => v.text() === 'before ');
  pty.emit('after');
  await until(() => v.text() === 'before after');
  v.s.input('ls\r');
  v.s.resize(120, 40);
  await until(() => pty.written.length === 1 && pty.sizes.length === 1);
  assert.deepEqual(pty.written, ['ls\r']);
  assert.deepEqual(pty.sizes, [[120, 40]]);
  pty.exit(3);
  await v.done;
  assert.equal(v.exit(), 3);
});

test('a scrollback larger than one frame arrives whole', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const r = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  const big = 'z'.repeat(MAX_FRAME + 1000);
  h.started[0]!.pty.emit(big);
  const v = await h.stream(c, (r.terminal as { id: string }).id);
  await until(() => v.bytes() === big.length);
});

test('a stream of an ended terminal gets the scrollback and the exit', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const r = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  h.started[0]!.pty.emit('done');
  h.started[0]!.pty.exit(7);
  const v = await h.stream(c, (r.terminal as { id: string }).id);
  await v.done;
  assert.equal(v.text(), 'done');
  assert.equal(v.exit(), 7);
});

test('an unknown terminal, a 9th viewer, oversize input and an unknown frame each close the stream', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const unknown = await h.stream(c, SID);
  await unknown.done;
  assert.ok(h.logs.includes('refused stream: unknown terminal'));

  const r = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  const id = (r.terminal as { id: string }).id;
  const pty = h.started[0]!.pty;
  const viewers = [];
  for (let i = 0; i < 8; i++) viewers.push(await h.stream(c, id));
  const ninth = await h.stream(c, id);
  await ninth.done;
  assert.ok(h.logs.some((l) => l.endsWith('too many viewers')));
  pty.emit('x');
  for (const v of viewers) await until(() => v.text() === 'x');

  viewers[0]!.s.input('i'.repeat(64 * 1024 + 1));
  await viewers[0]!.done;
  assert.ok(h.logs.some((l) => l.endsWith('input too large')));
  assert.deepEqual(pty.written, []);

  // A viewer that left frees its place.
  const again = await h.stream(c, id);
  await until(() => again.text() === 'x');

  // An unknown frame: send one raw over a stream of another terminal (this one has 8 viewers again).
  const r2 = await c.request('start', { beadId: 'b-2', mode: 'work', cwd: h.cwd });
  const sock = createConnection(h.pipe);
  t.after(() => sock.destroy());
  await new Promise<void>((resolve) => sock.once('connect', resolve));
  const { frames } = await clientHandshake(sock, { key: KEY, role: `stream:${(r2.terminal as { id: string }).id}` });
  const closed = new Promise<void>((resolve) => sock.once('close', () => resolve()));
  frames.listen(() => {});
  frames.onError = () => {};
  sock.write(encodeJson({ t: 'kill' }));
  await closed;
  assert.ok(h.logs.some((l) => l.endsWith('unknown frame')));
  assert.equal(pty.killed + h.started[1]!.pty.killed, 0);
  for (const l of h.logs) assert.ok(!l.includes('iiii'), l);
});

test('a viewer with over 2 MB unsent is closed', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const r = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  const id = (r.terminal as { id: string }).id;
  const sock = createConnection(h.pipe);
  t.after(() => sock.destroy());
  await new Promise<void>((resolve) => sock.once('connect', resolve));
  await clientHandshake(sock, { key: KEY, role: `stream:${id}` });
  sock.pause();
  await until(() => h.logs.some((l) => l.startsWith('stream opened')));
  const chunk = 'o'.repeat(64 * 1024);
  for (let i = 0; i < 80 && !h.logs.some((l) => l.includes('too slow')); i++) {
    h.started[0]!.pty.emit(chunk);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(h.logs.some((l) => l.includes('too slow')), h.logs.join('\n'));
});

test('a request without a whole-number id closes the connection', async (t) => {
  const h = await setup(t);
  const sock = createConnection(h.pipe);
  t.after(() => sock.destroy());
  await new Promise<void>((resolve) => sock.once('connect', resolve));
  const { frames } = await clientHandshake(sock, { key: KEY, role: 'control' });
  const closed = new Promise<void>((resolve) => sock.once('close', () => resolve()));
  frames.listen(() => {});
  frames.onError = () => {};
  sock.write(encodeJson({ op: 'ping' }));
  await closed;
});

test('a request whose handler throws is answered with the error, without a code', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  h.terminals.listThrows = true;
  const r = await c.request('list');
  assert.equal(r.ok, false);
  assert.equal(r.error, 'boom');
  assert.equal(r.code, undefined);
  h.terminals.listThrows = false;
  assert.equal((await c.request('list')).ok, true);
});

test('a throw outside a request handler closes only that connection and is logged', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  const other = await h.connect();
  h.terminals.listHuge = true;
  await assert.rejects(c.request('list'), /closed/);
  assert.ok(h.logs.some((l) => l.startsWith('closed a control connection') && l.includes('too large')), h.logs.join('\n'));
  h.terminals.listHuge = false;
  assert.equal((await other.request('ping')).ok, true);
  const d = await h.connect();
  assert.equal((await d.request('ping')).ok, true);
});

test('a client with the wrong key is refused at the handshake', async (t) => {
  const h = await setup(t);
  await assert.rejects(connectHost(h.pipe, { key: 'f'.repeat(64) }, 'control'));
  const c = await h.connect();
  assert.equal((await c.request('ping')).ok, true);
});

test('end refuses starts at once, answers the counts once the sessions are ended, then asks the host to stop', async (t) => {
  let ends = 0;
  let answered = 0;
  let finish!: (r: { ended: number; killed: number }) => void;
  // The host's own end takes a while: it is held here until the start below is refused.
  const held = new Promise<{ ended: number; killed: number }>((r) => (finish = r));
  const h = await setup(t, { end: () => (ends++, held), onEndAnswered: () => answered++ });
  const c = await h.connect();
  const ending = c.request('end', {}, 5000);
  await until(() => ends === 1);
  const start = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  assert.equal(start.code, 'stopping', JSON.stringify(start));
  assert.equal(h.started.length, 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(answered, 0, 'the host stopped before the end was answered');
  finish({ ended: 2, killed: 1 });
  const r = await ending;
  assert.deepEqual([r.ok, r.ended, r.killed], [true, 2, 1]);
  await until(() => answered === 1);
});

test('end with an extra key is refused and ends nothing', async (t) => {
  let ends = 0;
  const h = await setup(t, { onEnd: () => ends++ });
  const c = await h.connect();
  assert.equal((await c.request('end', { extra: 1 })).code, 'invalid');
  assert.equal(ends, 0);
});

// The host exits right after the answer. Destroying the connection with the answer still unread can lose it on a
// Windows pipe, so the host finishes the connection instead, which waits there until the client has read it.
test('the answer to end is the last thing on its connection: the host finishes it before it is asked to stop', async (t) => {
  let answered = 0;
  const h = await setup(t, { onEnd: () => {}, onEndAnswered: () => answered++ });
  const c = await h.connect();
  const r = await c.request('end', {}, 5000);
  assert.equal(r.ok, true, JSON.stringify(r));
  // Nothing here closes the client: only the host finishing its side does.
  await until(() => c.closed);
  await until(() => answered === 1);
  await new Promise((r2) => setTimeout(r2, 50));
  assert.equal(answered, 1);
});

test('a control client of another protocol may only list and end', async (t) => {
  let ended = 0;
  const h = await setup(t, { onEnd: () => ended++ });
  const older = await h.connect('control', 0);
  const newer = await h.connect('control', 99);
  for (const c of [older, newer]) {
    const l = await c.request('list');
    assert.equal(l.ok, true);
    assert.deepEqual(l.terminals, []);
    for (const op of ['ping', 'start', 'stop', 'typeLine', 'write', 'resize', 'watch']) {
      const r = await c.request(op);
      assert.equal(r.ok, false, op);
      assert.equal(r.code, 'invalid', op);
      assert.match(r.error!, /another protocol/, op);
    }
  }
  assert.equal(h.started.length, 0);
  assert.equal((await newer.request('end')).ok, true);
  await until(() => ended === 1);
});

test('a newer app lists an older host\'s sessions read-only and offers End host', async (t) => {
  let ended = 0;
  const h = await setup(t, { protocol: 0, version: '0.9.0', onEnd: () => ended++ });
  // A session the older app started.
  const old = await h.connect('control', 0);
  const started = await old.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  assert.equal(started.ok, true);
  const id = (started.terminal as { id: string }).id;
  const connect = () => connectHost(h.pipe, { key: KEY }, 'control');
  const ht = new HostTerminals({ configDir: '', root: '', env: {}, ensure: connect, find: connect });
  t.after(() => ht.close());

  assert.deepEqual((await ht.list()).map((x) => x.id), [id]);
  assert.equal((await ht.liveFor('b-1'))?.id, id);
  const message = "These sessions run on Strand 0.9.0. End them to use this version's terminals.";
  assert.deepEqual(await ht.host(), { running: true, version: '0.9.0', readOnly: true, message });
  await assert.rejects(ht.start({ beadId: 'b-2', cwd: h.cwd, mode: 'work' }), (e: Error) => e instanceof HostSkewError && e.message === message);
  assert.equal(await ht.kill(id), false);
  assert.equal(await ht.write(id, 'x'), false);
  assert.equal(await ht.resize(id, 100, 30), false);
  assert.equal(await ht.typeLine('b-1', 'hi'), 0);
  assert.equal(await ht.attach(id, () => {}, () => {}), undefined);
  assert.equal(h.started.length, 1, 'nothing more started');
  assert.equal(h.started[0]!.pty.written.length, 0, 'nothing typed into the old session');

  assert.equal(await ht.endHost(), true);
  await until(() => ended === 1);
});

test('a control client that watches is told when a session ends; one that does not is sent nothing', async (t) => {
  const h = await setup(t);
  const watcher = await h.connect();
  const events: unknown[] = [];
  assert.equal((await watcher.watch!((e) => events.push(e))).ok, true);
  // A client that never watches, read frame by frame, as an older cockpit reads it.
  const raw = createConnection(h.pipe);
  t.after(() => raw.destroy());
  await new Promise<void>((resolve, reject) => raw.once('connect', resolve).once('error', reject));
  const { frames } = await clientHandshake(raw, { key: KEY, role: 'control' });
  const got: unknown[] = [];
  frames.listen((f) => got.push(f.type === 0 ? f.json : f.data));

  const r = await watcher.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  const id = (r.terminal as { id: string }).id;
  h.started[0]!.pty.exit(3);
  await until(() => events.length === 1);
  assert.deepEqual(events, [{ t: 'ended', terminalId: id }]);
  assert.equal(watcher.closed, false);
  raw.write(encodeJson({ id: 1, op: 'ping' }));
  await until(() => got.length > 0);
  assert.deepEqual(got, [{ id: 1, ok: true, pong: true, hostId: HOST_ID }], 'only the answer to its own request');
});

test('a watch with extra fields is refused, and so is one from a session', async (t) => {
  const h = await setup(t);
  const c = await h.connect();
  assert.equal((await c.request('watch', { extra: 1 })).code, 'invalid');
  const r = await c.request('start', { beadId: 'b-1', mode: 'work', cwd: h.cwd });
  const env = h.started[0]!.env;
  const s = await connectHost(h.pipe, { token: env.STRAND_SESSION_TOKEN!, session: r.sessionId as string }, 'session');
  t.after(() => s.close());
  const w = await s.request('watch');
  assert.equal(w.ok, false);
  assert.match(w.error!, /not allowed for a session/);
});

test('HostTerminals wakes its listeners within 1 s of a session ending, also after the host restarts', async (t) => {
  const first = await setup(t);
  let pipe = first.pipe;
  const connect = () => connectHost(pipe, { key: KEY }, 'control');
  const ht = new HostTerminals({ configDir: '', root: '', env: {}, ensure: connect, find: connect });
  t.after(() => ht.close());
  let woken = 0;
  ht.onSessionEnded(() => woken++);
  await ht.start({ beadId: 'b-1', cwd: first.cwd, mode: 'work' });
  first.started[0]!.pty.exit(0);
  await until(() => woken === 1, 1000);

  // The host stops: its sessions are gone with it, so the lost connection wakes too.
  await first.host.close();
  await until(() => woken === 2, 1000);

  // A new host: the connection made again watches again.
  const second = await setup(t);
  pipe = second.pipe;
  await ht.list();
  const other = await second.connect();
  await other.request('start', { beadId: 'b-2', mode: 'work', cwd: second.cwd });
  second.started[0]!.pty.exit(0);
  await until(() => woken === 3, 1000);

  // Closing on purpose is not a session ending.
  ht.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(woken, 3);
});

test('HostTerminals does not watch a host of another protocol', async (t) => {
  const h = await setup(t, { protocol: 0, version: '0.9.0' });
  const connect = () => connectHost(h.pipe, { key: KEY }, 'control');
  const ht = new HostTerminals({ configDir: '', root: '', env: {}, ensure: connect, find: connect });
  t.after(() => ht.close());
  ht.onSessionEnded(() => {});
  await ht.list();
  await until(() => h.logs.some((l) => /refused/.test(l)), 200).catch(() => {});
  assert.deepEqual(h.logs.filter((l) => /refused/.test(l)), [], 'no watch was sent to be refused');
});

test('HostTerminals.host says whether a host runs and whether it is this version', async (t) => {
  const none = new HostTerminals({ configDir: '', root: '', env: {}, find: async () => undefined });
  assert.deepEqual(await none.host(), { running: false });
  assert.equal(await none.endHost(), false);
  const h = await setup(t, { version: '1.2.3', onEnd: () => {} });
  const connect = () => connectHost(h.pipe, { key: KEY }, 'control');
  const ht = new HostTerminals({ configDir: '', root: '', env: {}, ensure: connect, find: connect });
  t.after(() => ht.close());
  assert.deepEqual(await ht.host(), { running: true, version: '1.2.3', readOnly: false });
});
