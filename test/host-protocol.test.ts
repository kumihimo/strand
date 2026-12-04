import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  FrameReader, MAX_FRAME, PROTOCOL, clientHandshake, encodeBinary, encodeJson, serverHandshake,
  type Frame, type FrameSource,
} from '../src/host/protocol.ts';
import { tmpDir } from './fixtures/tmp.ts';

const KEY = randomBytes(32).toString('hex');
const OTHER = randomBytes(32).toString('hex');
const SID = randomUUID();
const TOKEN = randomBytes(32).toString('hex');
const TID = randomUUID();

function sockPath(): string {
  return process.platform === 'win32' ? `\\\\.\\pipe\\strand-test-${randomBytes(6).toString('hex')}` : join(tmpDir('strand-proto-'), 's.sock');
}

/** Record every byte a socket reads or writes. */
function record(s: net.Socket, log: Buffer[]): net.Socket {
  s.on('data', (d: Buffer) => log.push(Buffer.from(d)));
  const w = s.write.bind(s) as (...a: unknown[]) => boolean;
  (s as unknown as { write: unknown }).write = (...a: unknown[]) => {
    const c = a[0];
    log.push(Buffer.from(c as Buffer));
    return w(...a);
  };
  return s;
}

type Rig = { server: net.Server; path: string; serverLog: Buffer[]; clientLog: Buffer[]; client: net.Socket; result: Promise<unknown> };

async function rig(serverOpts: Parameters<typeof serverHandshake>[1], clientFn: (s: net.Socket) => Promise<unknown>): Promise<Rig & { sres: Promise<PromiseSettledResult<unknown>> }> {
  const path = sockPath();
  const serverLog: Buffer[] = [];
  const clientLog: Buffer[] = [];
  let resolveS!: (r: PromiseSettledResult<unknown>) => void;
  const sres = new Promise<PromiseSettledResult<unknown>>((r) => (resolveS = r));
  const server = net.createServer((sock) => {
    record(sock, serverLog);
    serverHandshake(sock, serverOpts).then((v) => resolveS({ status: 'fulfilled', value: v }), (e) => resolveS({ status: 'rejected', reason: e }));
  });
  await new Promise<void>((r) => server.listen(path, r));
  const client = record(net.connect(path), clientLog);
  const result = clientFn(client);
  result.catch(() => {});
  return { server, path, serverLog, clientLog, client, result, sres };
}

function done(r: Rig): void {
  r.client.destroy();
  r.server.close();
}

function noSecrets(...logs: Buffer[][]): void {
  const all = Buffer.concat(logs.flat());
  for (const secret of [KEY, TOKEN]) {
    assert.ok(!all.includes(Buffer.from(secret, 'utf8')), 'secret as hex text');
    assert.ok(!all.includes(Buffer.from(secret, 'hex')), 'secret as raw bytes');
  }
}

test('control handshake succeeds and no secret crosses the wire', async () => {
  const r = await rig({ key: KEY, version: '9.9.9' }, (s) => clientHandshake(s, { key: KEY, role: 'control' }));
  const c = (await r.result) as { version: string; protocol: number };
  const s = (await r.sres) as PromiseFulfilledResult<{ role: string }>;
  assert.deepEqual([c.version, c.protocol], ['9.9.9', PROTOCOL]);
  assert.equal(s.value.role, 'control');
  noSecrets(r.serverLog, r.clientLog);
  done(r);
});

test('stream role succeeds with the key', async () => {
  const role = `stream:${TID}`;
  const r = await rig({ key: KEY }, (s) => clientHandshake(s, { key: KEY, role }));
  await r.result;
  assert.equal(((await r.sres) as PromiseFulfilledResult<{ role: string }>).value.role, role);
  done(r);
});

test('session role succeeds with the token and the session id', async () => {
  const r = await rig(
    { key: KEY, secretFor: (role, sid) => (role === 'session' && sid === SID ? TOKEN : role === 'session' ? undefined : KEY) },
    (s) => clientHandshake(s, { token: TOKEN, role: 'session', session: SID }),
  );
  await r.result;
  const v = ((await r.sres) as PromiseFulfilledResult<{ role: string; sessionId: string }>).value;
  assert.deepEqual([v.role, v.sessionId], ['session', SID]);
  noSecrets(r.serverLog, r.clientLog);
  done(r);
});

test('session with an unknown id is closed', async () => {
  const r = await rig({ key: KEY, secretFor: () => undefined }, (s) => clientHandshake(s, { token: TOKEN, role: 'session', session: SID }));
  await assert.rejects(r.result);
  assert.equal((await r.sres).status, 'rejected');
  noSecrets(r.serverLog, r.clientLog);
  done(r);
});

test('wrong key on the client: the host proof fails, nothing after hello is sent, no ok', async () => {
  const r = await rig({ key: KEY }, (s) => clientHandshake(s, { key: OTHER, role: 'control' }));
  await assert.rejects(r.result);
  assert.equal((await r.sres).status, 'rejected');
  // the client fails on the host proof first, so nothing after hello was sent either way
  assert.ok(!Buffer.concat(r.serverLog).includes('"ok"'));
  noSecrets(r.serverLog, r.clientLog);
  done(r);
});

test('raw client with a wrong auth proof gets closed without ok', async () => {
  const path = sockPath();
  const serverLog: Buffer[] = [];
  let outcome!: Promise<unknown>;
  const server = net.createServer((sock) => {
    record(sock, serverLog);
    outcome = serverHandshake(sock, { key: KEY }).catch((e) => e);
  });
  await new Promise<void>((r) => server.listen(path, r));
  const c = net.connect(path);
  const reader = new FrameReader();
  const got: Frame[] = [];
  c.on('data', (d: Buffer) => got.push(...reader.push(d)));
  c.write(encodeJson({ t: 'hello', protocol: PROTOCOL, role: 'control', nonce: randomBytes(16).toString('hex') }));
  await new Promise((r) => setTimeout(r, 100));
  c.write(encodeJson({ t: 'auth', proof: '0'.repeat(64) }));
  await new Promise<void>((r) => c.on('close', () => r()));
  assert.ok(await outcome instanceof Error);
  assert.equal(got.length, 1);
  assert.equal((got[0] as { json: { t: string } }).json.t, 'hello');
  server.close();
});

test('server with the wrong key: client rejects and the server saw no auth frame', async () => {
  const r = await rig({ key: OTHER }, (s) => clientHandshake(s, { key: KEY, role: 'control' }));
  await assert.rejects(r.result, /host proof/);
  await r.sres;
  // the client never wrote an auth frame (the host's own hello carries no such text either way)
  assert.ok(!Buffer.concat(r.clientLog).includes('"auth"'));
  done(r);
});

test('a first frame that is not hello is closed', async () => {
  const r = await rig({ key: KEY }, async (s) => {
    s.write(encodeJson({ t: 'auth', proof: '0'.repeat(64) }));
    await new Promise((res) => s.on('close', res));
  });
  await r.result;
  assert.equal((await r.sres).status, 'rejected');
  done(r);
});

test('extra keys, bad role and bad nonce in hello are closed', async () => {
  const bad = [
    { t: 'hello', protocol: 1, role: 'control', nonce: 'a'.repeat(32), extra: 1 },
    { t: 'hello', protocol: 1, role: 'admin', nonce: 'a'.repeat(32) },
    { t: 'hello', protocol: 1, role: 'stream:nope', nonce: 'a'.repeat(32) },
    { t: 'hello', protocol: 1, role: 'control', nonce: 'A'.repeat(32) },
    { t: 'hello', protocol: 1, role: 'control', nonce: 'a'.repeat(32), session: SID },
    { t: 'hello', protocol: 1, role: 'session', nonce: 'a'.repeat(32) },
  ];
  for (const hello of bad) {
    const r = await rig({ key: KEY }, async (s) => {
      s.write(encodeJson(hello));
      await new Promise((res) => s.on('close', res));
    });
    await r.result;
    assert.equal((await r.sres).status, 'rejected', JSON.stringify(hello));
    done(r);
  }
});

test('a silent client is closed after the limit', async () => {
  const r = await rig({ key: KEY, timeoutMs: 100 }, async (s) => {
    await new Promise((res) => s.on('close', res));
  });
  await r.result;
  const s = await r.sres;
  assert.equal(s.status, 'rejected');
  assert.match(String((s as PromiseRejectedResult).reason), /timed out/);
  done(r);
});

test('a silent host makes the client time out', async () => {
  const path = sockPath();
  const server = net.createServer(() => {});
  await new Promise<void>((r) => server.listen(path, r));
  const c = net.connect(path);
  await assert.rejects(clientHandshake(c, { key: KEY, role: 'control', timeoutMs: 100 }), /timed out/);
  server.close();
});

test('an oversize declared length closes at once', async () => {
  const r = await rig({ key: KEY }, async (s) => {
    const head = Buffer.alloc(5);
    head.writeUInt32BE(MAX_FRAME + 1, 0);
    s.write(head);
    await new Promise((res) => s.on('close', res));
  });
  await r.result;
  const s = await r.sres;
  assert.equal(s.status, 'rejected');
  assert.match(String((s as PromiseRejectedResult).reason), /too large/);
  done(r);
});

/** A fake host on protocol 2 that proves `key` (or sends a bad proof when key is undefined). */
async function fakeHost(key: string | undefined, log: Buffer[]): Promise<{ path: string; server: net.Server }> {
  const path = sockPath();
  const server = net.createServer((sock) => {
    record(sock, log);
    const reader = new FrameReader();
    sock.on('data', (d: Buffer) => {
      for (const f of reader.push(d)) {
        const m = (f as { json: { t: string; nonce: string } }).json;
        if (m.t === 'auth') {
          sock.write(encodeJson({ t: 'ok' }));
          continue;
        }
        const proof = key === undefined ? '0'.repeat(64) : createHmac('sha256', key).update('host' + m.nonce).digest('hex');
        sock.write(encodeJson({ t: 'hello', protocol: 2, version: '9.9.9', nonce: 'a'.repeat(32), proof }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(path, r));
  return { path, server };
}

test('a stream to a host of another protocol names both numbers on the client', async () => {
  const log: Buffer[] = [];
  const { path, server } = await fakeHost(KEY, log);
  await assert.rejects(clientHandshake(net.connect(path), { key: KEY, role: `stream:${TID}` }), /client 1, host 2/);
  noSecrets(log);
  server.close();
});

test('a control connection to a host of another protocol completes, reporting the host protocol and version', async () => {
  const log: Buffer[] = [];
  const { path, server } = await fakeHost(KEY, log);
  const s = net.connect(path);
  const r = await clientHandshake(s, { key: KEY, role: 'control' });
  assert.equal(r.protocol, 2);
  assert.equal(r.version, '9.9.9');
  noSecrets(log);
  s.destroy();
  server.close();
});

test('a protocol mismatch with a bad proof is a failed host proof, not version skew', async () => {
  const log: Buffer[] = [];
  const { path, server } = await fakeHost(undefined, log);
  await assert.rejects(clientHandshake(net.connect(path), { key: KEY, role: 'control' }), /host proof failed/);
  noSecrets(log);
  server.close();
});

test('a host that sees a different client protocol for a control connection completes the handshake', async () => {
  const r = await rig({ key: KEY }, (s) => clientHandshake(s, { key: KEY, role: 'control', protocol: 7 }));
  const c = (await r.result) as { protocol: number };
  assert.equal(c.protocol, PROTOCOL);
  const s = await r.sres;
  assert.equal(s.status, 'fulfilled');
  assert.equal((s as PromiseFulfilledResult<{ protocol: number; role: string }>).value.protocol, 7);
  noSecrets(r.serverLog, r.clientLog);
  done(r);
});

test('a host that sees a different client protocol for a stream answers hello then closes', async () => {
  const r = await rig({ key: KEY }, async (s) => {
    const reader = new FrameReader();
    const got: Frame[] = [];
    s.on('data', (d: Buffer) => got.push(...reader.push(d)));
    s.write(encodeJson({ t: 'hello', protocol: 7, role: `stream:${TID}`, nonce: 'a'.repeat(32) }));
    await new Promise((res) => s.on('close', res));
    return got;
  });
  const got = (await r.result) as Frame[];
  assert.equal(got.length, 1);
  assert.equal((got[0] as { json: { protocol: number } }).json.protocol, PROTOCOL);
  const s = await r.sres;
  assert.match(String((s as PromiseRejectedResult).reason), /client 7, host 1/);
  noSecrets(r.serverLog);
  done(r);
});

test('frames after the handshake are not lost', async () => {
  const path = sockPath();
  const server = net.createServer((sock) => {
    serverHandshake(sock, { key: KEY }).then(() => sock.write(Buffer.concat([encodeBinary(Buffer.from('hi')), encodeJson({ n: 1 })])));
  });
  await new Promise<void>((r) => server.listen(path, r));
  const c = net.connect(path);
  const { frames } = await clientHandshake(c, { key: KEY, role: 'control' });
  const a = await (frames as FrameSource).next();
  const b = await frames.next();
  assert.deepEqual(a, { type: 1, data: Buffer.from('hi') });
  assert.deepEqual(b, { type: 0, json: { n: 1 } });
  c.destroy();
  server.close();
});

test('FrameReader handles split chunks, bad types and bad JSON', () => {
  const buf = Buffer.concat([encodeJson({ a: 1 }), encodeBinary(Buffer.from([1, 2, 3]))]);
  const r = new FrameReader();
  const out: Frame[] = [];
  for (const byte of buf) out.push(...r.push(Buffer.from([byte])));
  assert.equal(out.length, 2);
  assert.throws(() => new FrameReader().push(Buffer.from([0, 0, 0, 0, 2])), /type/);
  assert.throws(() => new FrameReader().push(Buffer.concat([Buffer.from([0, 0, 0, 1, 0]), Buffer.from('{')])), /JSON/);
});
