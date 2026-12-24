// The cockpit server as the desktop app runs it: in Electron's main process (RFC 0005 section 5, ADR 0036).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect } from 'node:net';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import WebSocket from 'ws';
import { baseEnv } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';
import { buildCtx } from '../src/cli/ctx.ts';
import { newToken } from '../src/cockpit/auth.ts';
import { addNews, readNews, takeNews } from '../src/core/news-store.ts';
import { appServerPort, startAppServer, type AppServerOptions } from '../src/cockpit/app-server.ts';
import { REPO_ROOT } from '../src/cockpit/server.ts';

function sandboxEnv(): NodeJS.ProcessEnv {
  const ws = tmpDir('strand-app-');
  mkdirSync(join(ws, 'tracker', '.beads'), { recursive: true });
  const cfg = join(ws, 'config');
  const env: NodeJS.ProcessEnv = { ...baseEnv(), STRAND_WORKSPACE: ws, XDG_CONFIG_HOME: cfg, APPDATA: cfg, HOME: cfg, USERPROFILE: cfg, XDG_RUNTIME_DIR: join(ws, 'run') };
  delete env.STRAND_GITEA_URL;
  delete env.STRAND_GITEA_TOKEN;
  delete env.STRAND_ARTEFACTS_VCS;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.STRAND_COCKPIT_DRY_OPEN;
  return env;
}

/** A server started the way electron/main.ts starts it: a fresh key, port 0, the app's own ctx. */
async function startAsMain(env = sandboxEnv(), more: Partial<AppServerOptions> = {}) {
  const key = newToken();
  const ctx = buildCtx(env, { out: () => {}, err: () => {} });
  const server = await startAppServer({ ctx, token: key, port: 0, ...more });
  return { ...server, key, ctx };
}

type Reply = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

/** node:http, since fetch() refuses to set Host. */
function get(port: number, path: string, headers: Record<string, string>, method = 'GET', body?: string): Promise<Reply> {
  return new Promise((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body: text }));
    });
    req.on('error', fail);
    req.end(body);
  });
}

function portRefused(port: number): Promise<boolean> {
  return new Promise((done) => {
    const s = connect({ host: '127.0.0.1', port });
    s.once('connect', () => {
      s.destroy();
      done(false);
    });
    s.once('error', (e: NodeJS.ErrnoException) => done(e.code === 'ECONNREFUSED'));
  });
}

test('AT-1 the app server runs in this process on 127.0.0.1, on any free port', async () => {
  const s = await startAsMain();
  try {
    assert.ok(s.port > 0);
    const health = await get(s.port, '/api/health', { cookie: `strand_key=${s.key}` });
    assert.equal(health.status, 200);
  } finally {
    await s.close();
  }
});

test('AT-7 the app looks for pull request news while it runs, and not once it is closed', async () => {
  const running = await startAsMain();
  const closed = await startAsMain();
  // What a crash left behind comes back at the first look, before anybody is asked anything.
  const left = (s: typeof running) => {
    const dir = s.ctx.config.trackerDir;
    addNews(dir, 'sub-a1', { pull: 'a/b#1', checks: { sha: 's', names: [], more: 1, since: '2026-11-25T10:00:00.000Z', done: true } });
    assert.ok(takeNews(dir, 'sub-a1', Date.now() - 120_000));
    return () => readNews(dir, 'sub-a1') !== undefined;
  };
  const [isBack, never] = [left(running), left(closed)];
  await closed.close();
  try {
    const end = Date.now() + 15_000;
    while (!isBack() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.ok(isBack());
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(never(), false);
  } finally {
    await running.close();
  }
});

test('AT-1 the app looks for what to tell on the desktop while it runs, and only for a desktop', async () => {
  let looks = 0;
  const desktop = { inView: async () => void looks++, show: () => {} };
  const env = sandboxEnv();
  const s = await startAsMain(env, { desktop });
  const marks = (ctx: typeof s.ctx) => existsSync(join(ctx.config.trackerDir, '.strand', 'notified', 'looked-notifyReview'));
  s.ctx.beads.listAll = async () => [];
  const none = await startAsMain();
  none.ctx.beads.listAll = async () => [];
  try {
    const end = Date.now() + 15_000;
    while (!marks(s.ctx) && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
    assert.ok(marks(s.ctx));
    assert.equal(looks, 1);
    await new Promise((r) => setTimeout(r, 1_000));
    assert.equal(marks(none.ctx), false);
  } finally {
    await Promise.all([s.close(), none.close()]);
  }
});

test('AT-5 main hears of saved settings once they are in force', async () => {
  const seen: unknown[] = [];
  const s: Awaited<ReturnType<typeof startAsMain>> = await startAsMain(undefined, { onSettings: () => seen.push(s.ctx.config.tray) });
  try {
    const put = (tray: string) => get(s.port, '/api/settings', { cookie: `strand_key=${s.key}`, origin: `http://127.0.0.1:${s.port}`, 'content-type': 'application/json' }, 'PUT', JSON.stringify({ tray }));
    assert.equal((await put('off')).status, 200);
    assert.equal((await put('maybe')).status, 400);
    assert.deepEqual(seen, ['off']);
  } finally {
    await s.close();
  }
});

test('AT-1 appServerPort: STRAND_COCKPIT_PORT when set, else 0; a bad value is refused', () => {
  assert.equal(appServerPort({}), 0);
  assert.equal(appServerPort({ STRAND_COCKPIT_PORT: '4790' }), 4790);
  assert.equal(appServerPort({ STRAND_COCKPIT_PORT: '0' }), 0);
  for (const bad of ['', 'x', '-1', '65536', '1.5', ' 80']) assert.throws(() => appServerPort({ STRAND_COCKPIT_PORT: bad }), /STRAND_COCKPIT_PORT/, bad);
});

test('AT-1 main starts the server itself and spawns no cockpit child; strand cockpit has no --ipc', async () => {
  const src = readFileSync(join(REPO_ROOT, 'electron', 'main.ts'), 'utf8');
  assert.match(src, /import \{[^}]*\bstartAppServer\b[^}]*\} from '\.\.\/src\/cockpit\/app-server\.ts'/);
  assert.doesNotMatch(src, /node:child_process/);
  assert.doesNotMatch(src, /--ipc|serverCommand|parseReady/);
  // strand cockpit itself is gone (ADR 0036).
  assert.equal(existsSync(join(REPO_ROOT, 'src', 'cli', 'commands', 'cockpit.ts')), false);
});

test('AT-2 after close nothing listens on the port', async () => {
  const s = await startAsMain();
  assert.equal(await portRefused(s.port), false);
  await s.close();
  assert.equal(await portRefused(s.port), true);
});

test('AT-2 close also frees the port with a WebSocket still open', async () => {
  const s = await startAsMain();
  const origin = `http://127.0.0.1:${s.port}`;
  const sock = new WebSocket(`ws://127.0.0.1:${s.port}/api/terminals/none/io`, { headers: { cookie: `strand_key=${s.key}`, origin } });
  await new Promise((r) => {
    sock.once('close', r);
    sock.once('error', r);
    sock.once('open', r);
  });
  await s.close();
  assert.equal(await portRefused(s.port), true);
});

/** What `p` came to within `ms`, else 'waiting'. */
const within = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => 'closed'), new Promise((r) => setTimeout(r, ms, 'waiting'))]);

test('close does not wait for a connection that has asked nothing: Chromium opens spare ones', async () => {
  const s = await startAsMain();
  const spare = connect({ host: '127.0.0.1', port: s.port });
  spare.on('error', () => {});
  await new Promise((r) => spare.once('connect', r));
  await new Promise((r) => setTimeout(r, 50));
  try {
    assert.equal(await within(s.close(), 3_000), 'closed');
    assert.ok(await portRefused(s.port));
  } finally {
    spare.destroy();
  }
});

test('close lets a request finish, also one whose page has gone, and never waits longer than its limit', async () => {
  for (const [takes, limit, gone] of [[300, 5_000, false], [300, 5_000, true], [60_000, 400, false], [60_000, 400, true]] as const) {
    const env = sandboxEnv();
    const key = newToken();
    const ctx = buildCtx(env, { out: () => {}, err: () => {} });
    let began = () => {};
    const started = new Promise<void>((r) => (began = r));
    let timer: NodeJS.Timeout | undefined;
    let finished = false;
    const beads = ctx.beads as unknown as { listAll: () => Promise<unknown> };
    beads.listAll = () => (began(), new Promise((r) => (timer = setTimeout(() => ((finished = true), r([])), takes))));
    const s = await startAppServer({ ctx, token: key, port: 0, closeMs: limit });
    // Keep-alive, as the page's own connections are.
    const sock = connect({ host: '127.0.0.1', port: s.port });
    sock.on('error', () => {});
    sock.write(`GET /api/board HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nCookie: strand_key=${key}\r\n\r\n`);
    await started;
    if (gone) {
      // The app closes its window first, and a write the page asked for just before still has to finish.
      sock.destroy();
      await new Promise((r) => setTimeout(r, 50));
    }
    const t0 = Date.now();
    assert.equal(await within(s.close(), 3_000), 'closed', `a request of ${takes} ms${gone ? ', page gone' : ''}`);
    if (takes < limit) assert.ok(finished, 'the request was cut off');
    else assert.ok(Date.now() - t0 >= limit - 50, 'it did not wait for the request');
    clearTimeout(timer);
    sock.destroy();
  }
});

test('AT-3 rule 6 against the server main starts: Host, Origin, key, framing', async () => {
  const s = await startAsMain();
  const p = s.port;
  const key = { cookie: `strand_key=${s.key}` };
  try {
    // The key cookie: nothing without it, page or API.
    assert.equal((await get(p, '/api/health', {})).status, 401);
    assert.equal((await get(p, '/', {})).status, 401);
    assert.equal((await get(p, '/api/health', { cookie: `strand_key=${'0'.repeat(64)}` })).status, 401);
    assert.equal((await get(p, '/api/health', key)).status, 200);
    // Host allow-list, fail closed.
    assert.equal((await get(p, '/api/health', { ...key, host: `localhost:${p}` })).status, 200);
    for (const host of ['evil.example', `127.0.0.1:${p + 1}`, `0.0.0.0:${p}`]) {
      const r = await get(p, '/api/health', { ...key, host });
      assert.equal(r.status, 403, host);
      assert.deepEqual(JSON.parse(r.body), { error: 'This address is not allowed.' });
    }
    // Origin.
    assert.equal((await get(p, '/api/health', { ...key, origin: `http://127.0.0.1:${p}` })).status, 200);
    for (const origin of ['http://127.0.0.1:1', 'null', `https://127.0.0.1:${p}`]) {
      const r = await get(p, '/api/health', { ...key, origin });
      assert.equal(r.status, 403, origin);
      assert.deepEqual(JSON.parse(r.body), { error: 'This page is not allowed.' });
    }
    // Anti-framing on pages, API replies and refusals.
    for (const [path, h] of [['/', key], ['/api/health', key], ['/api/health', {}]] as const) {
      assert.equal((await get(p, path, h)).headers['x-frame-options'], 'DENY', path);
    }
    assert.match(String((await get(p, '/', key)).headers['content-security-policy']), /frame-ancestors 'none'/);
  } finally {
    await s.close();
  }
});

test('AT-3 rule 6 against the server main starts: WebSocket Origin and key', async () => {
  const s = await startAsMain();
  const p = s.port;
  const status = (headers: Record<string, string>) =>
    new Promise<number>((done) => {
      const sock = new WebSocket(`ws://127.0.0.1:${p}/api/terminals/t1/io`, { headers });
      sock.once('unexpected-response', (_req, res) => {
        done(res.statusCode ?? 0);
        sock.terminate();
      });
      sock.once('open', () => {
        done(101);
        sock.close();
      });
      sock.once('error', () => {});
    });
  try {
    const cookie = `strand_key=${s.key}`;
    assert.equal(await status({ cookie }), 403, 'no Origin');
    assert.equal(await status({ cookie, origin: 'http://evil.example' }), 403, 'foreign Origin');
    assert.equal(await status({ origin: `http://127.0.0.1:${p}` }), 401, 'no key');
  } finally {
    await s.close();
  }
});

test('AT-3 rule 6 against the server main starts: the open allowlist and CSP sandbox on artefacts', async () => {
  const env = sandboxEnv();
  const art = join(env.STRAND_WORKSPACE!, 'tracker', 'artefacts', 't-1');
  mkdirSync(art, { recursive: true });
  writeFileSync(join(art, 'mockup.html'), '<script>alert(1)</script>');
  writeFileSync(join(art, 'pic.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const s = await startAsMain(env);
  const p = s.port;
  const h = { cookie: `strand_key=${s.key}`, 'content-type': 'application/json', origin: `http://127.0.0.1:${p}` };
  try {
    for (const rel of ['mockup.html', 'pic.svg']) {
      const r = await get(p, `/api/beads/t-1/artefact?rel=${rel}`, h);
      assert.equal(r.status, 200, rel);
      assert.match(String(r.headers['content-security-policy']), /^sandbox; /, rel);
    }
    assert.equal((await get(p, '/api/beads/t-1/artefact?rel=..%2F..%2Fx', h)).status, 400);
    for (const body of [{ url: 'file:///etc/passwd' }, { url: 'javascript:alert(1)' }, { path: '../../x', beadId: 't-1' }]) {
      assert.equal((await get(p, '/api/open', h, 'POST', JSON.stringify(body))).status, 400, JSON.stringify(body));
    }
  } finally {
    await s.close();
  }
});

/** Relative and package import specifiers of a source file: static, dynamic and require. */
function importsOf(src: string): string[] {
  const out: string[] = [];
  for (const m of src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm)) out.push(m[1]);
  return out;
}

/** Every repo file reached from `entries` through relative imports, with its specifiers. */
function closure(entries: string[]): Map<string, string[]> {
  const seen = new Map<string, string[]>();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    const specs = importsOf(readFileSync(file, 'utf8'));
    seen.set(file, specs);
    for (const s of specs) if (s.startsWith('.')) queue.push(resolve(dirname(file), s));
  }
  return seen;
}

const sourcesIn = (dir: string) =>
  readdirSync(dir)
    .map((f) => join(dir, f))
    .filter((f) => statSync(f).isFile() && /\.(ts|cjs)$/.test(f));

test('AT-4 nothing under electron/ or src/cockpit/ imports node-pty, directly or through another module', () => {
  const entries = [...sourcesIn(join(REPO_ROOT, 'electron')), ...sourcesIn(join(REPO_ROOT, 'src', 'cockpit'))];
  assert.ok(entries.some((f) => f.endsWith(join('electron', 'main.ts'))));
  const graph = closure(entries);
  const offenders = [...graph].filter(([, specs]) => specs.includes('node-pty')).map(([f]) => f);
  assert.deepEqual(offenders, []);
  // The scan does see node-pty where it belongs: the host's terminals.
  assert.ok(importsOf(readFileSync(join(REPO_ROOT, 'src', 'host', 'terminals.ts'), 'utf8')).includes('node-pty'));
});
