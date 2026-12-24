import { test } from 'node:test';
import { get as httpGet } from 'node:http';
import assert from 'node:assert/strict';
import { baseEnv } from './fixtures/env.ts';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildCtx } from '../src/cli/ctx.ts';
import { createServer, REPO_ROOT, uiNotBuiltHint } from '../src/cockpit/server.ts';
import { newToken, tokenMatches } from '../src/cockpit/auth.ts';
import { startAppServer } from '../src/cockpit/app-server.ts';
import type { Ctx } from '../src/cli/ctx.ts';
import { hostFile } from '../src/host/paths.ts';
import { configPath, homeDir } from '../src/core/config.ts';
import type { BdRun } from '../src/core/tracker.ts';
import { tmpDir } from './fixtures/tmp.ts';

function sandboxEnv(): NodeJS.ProcessEnv {
  const ws = tmpDir('strand-');
  // An existing install: the workspace's tracker has its Beads folder (no bd runs against it here).
  mkdirSync(join(ws, 'tracker', '.beads'), { recursive: true });
  const cfg = join(ws, 'config');
  const env: NodeJS.ProcessEnv = { ...baseEnv(), STRAND_WORKSPACE: ws, XDG_CONFIG_HOME: cfg, APPDATA: cfg, HOME: cfg, USERPROFILE: cfg, XDG_RUNTIME_DIR: join(ws, 'run') };
  delete env.STRAND_GITEA_URL;
  delete env.STRAND_GITEA_TOKEN;
  delete env.STRAND_ARTEFACTS_VCS;
  // Transcripts are looked up under <home>/.claude, which is the sandbox: never the real one.
  delete env.CLAUDE_CONFIG_DIR;
  return env;
}

const TOKEN = 'a'.repeat(64);
const MSG = 'Open the cockpit in the Strand desktop app.';

async function app(uiDir?: string) {
  return createServer({ ctx: buildCtx(sandboxEnv()), token: TOKEN, uiDir, allowedHosts: 'any' });
}

/** The server as the app starts it (port 0, a fresh key), with its base URL. */
async function start(o: { ctx: Ctx; uiDir?: string; hostRoot?: string; bd?: BdRun }) {
  const key = newToken();
  const s = await startAppServer({ ...o, token: key, port: 0 });
  return { base: `http://127.0.0.1:${s.port}`, port: s.port, key, close: s.close };
}

test('newToken is 32 random bytes of hex, fresh each time', () => {
  assert.match(newToken(), /^[0-9a-f]{64}$/);
  assert.notEqual(newToken(), newToken());
});

test('tokenMatches rejects different lengths and wrong values', () => {
  assert.equal(tokenMatches(TOKEN, TOKEN), true);
  assert.equal(tokenMatches('short', TOKEN), false);
  assert.equal(tokenMatches('b'.repeat(64), TOKEN), false);
  assert.equal(tokenMatches(undefined, TOKEN), false);
});

test('/api/health requires the key', async () => {
  const s = await app();
  const none = await s.inject('/api/health');
  assert.equal(none.statusCode, 401);
  assert.deepEqual(none.json(), { error: 'Quit and reopen Strand.' });
  const wrong = await s.inject({ url: '/api/health', headers: { 'x-strand-key': 'b'.repeat(64) } });
  assert.equal(wrong.statusCode, 401);
  const ok = await s.inject({ url: '/api/health', headers: { 'x-strand-key': TOKEN } });
  assert.equal(ok.statusCode, 200);
  const body = ok.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.version, 'string');
  await s.close();
});

test('?key= is no way in: the right key in the URL is still the plain-text 401 and sets no cookie (ADR 0036)', async () => {
  const s = await app();
  for (const url of [`/?key=${TOKEN}`, '/?key=nope', `/api/health?key=${TOKEN}`]) {
    const r = await s.inject(url);
    assert.equal(r.statusCode, 401, url);
    assert.equal(r.headers['set-cookie'], undefined, url);
    assert.equal(r.headers.location, undefined, url);
  }
  await s.close();
});

test('/ without credentials is the plain-text 401', async () => {
  const s = await app();
  const none = await s.inject('/');
  assert.equal(none.statusCode, 401);
  assert.equal(none.body, MSG);
  assert.match(String(none.headers['content-type']), /text\/plain/);
  await s.close();
});

test('with the cookie, / shows the not-built page when uiDir is missing', async () => {
  const s = await app(join(tmpdir(), 'strand-no-such-ui-dir'));
  const r = await s.inject({ url: '/', headers: { cookie: `strand_key=${TOKEN}` } });
  assert.equal(r.statusCode, 200);
  assert.match(String(r.headers['content-type']), /text\/html/);
  assert.match(r.body, /npm run build:ui/);
  await s.close();
});

test('built UI is served with the cookie and refused without it', async () => {
  const ui = tmpDir('strand-ui-');
  writeFileSync(join(ui, 'index.html'), '<h1>cockpit ui</h1>');
  writeFileSync(join(ui, 'app.js'), 'console.log(1)');
  const s = await app(ui);
  const h = { cookie: `strand_key=${TOKEN}` };
  assert.match((await s.inject({ url: '/', headers: h })).body, /cockpit ui/);
  assert.equal((await s.inject({ url: '/app.js', headers: h })).statusCode, 200);
  assert.match((await s.inject({ url: '/some/client/route', headers: h })).body, /cockpit ui/);
  assert.equal((await s.inject('/app.js')).statusCode, 401);
  await s.close();
});

test('the app server listens on 127.0.0.1 and close stops it', async () => {
  const { base, key, close } = await start({ ctx: buildCtx(sandboxEnv()) });
  assert.equal((await fetch(`${base}/api/health`)).status, 401);
  assert.equal((await fetch(`${base}/api/health`, { headers: { 'x-strand-key': key } })).status, 200);
  await close();
  await assert.rejects(fetch(`${base}/api/health`));
});

/** A fresh-install env: no workspace named, the config folder empty, everything under one temp folder. */
function freshEnv(): { env: NodeJS.ProcessEnv; tracker: string } {
  const env = sandboxEnv();
  delete env.STRAND_WORKSPACE;
  const tracker = join(env.XDG_CONFIG_HOME!, 'strand', 'tracker');
  return { env, tracker };
}

/** A bd that records its calls, makes `.beads` on init, and fails `failOn` with "boom". */
function recordingBd(failOn?: string): { bd: BdRun; calls: { args: string[]; cwd: string; env: Record<string, string> }[] } {
  const calls: { args: string[]; cwd: string; env: Record<string, string> }[] = [];
  const bd: BdRun = async (args, o) => {
    calls.push({ args, cwd: o.cwd, env: o.env });
    if (args[0] === failOn) return { code: 1, stdout: '', stderr: 'boom' };
    if (args[0] === 'init') mkdirSync(join(o.cwd, '.beads'));
    return { code: 0, stdout: '', stderr: '' };
  };
  return { bd, calls };
}

test('on a fresh install, the app server creates the tracker beside the config with bd init', async () => {
  const { env, tracker } = freshEnv();
  const ctx = buildCtx(env, { err: () => {} });
  assert.equal(ctx.config.trackerDir, tracker);
  const { bd, calls } = recordingBd();
  const { close } = await start({ ctx, bd });
  await close();
  assert.deepEqual(calls.map((c) => c.args[0]), ['init', 'config']);
  assert.deepEqual(calls[0]!.args, ['init', '--prefix', 'bd']);
  assert.equal(calls[0]!.cwd, tracker);
  assert.equal(calls[0]!.env.BEADS_DIR, join(tracker, '.beads'));
  assert.ok(existsSync(join(tracker, '.beads')));
});

test('the app server does not touch a tracker that already has .beads', async () => {
  const { env, tracker } = freshEnv();
  mkdirSync(join(tracker, '.beads'), { recursive: true });
  const { bd, calls } = recordingBd();
  const { close } = await start({ ctx: buildCtx(env, { err: () => {} }), bd });
  await close();
  assert.deepEqual(calls, []);
});

test('when bd init fails, the app server still starts and reports the error', async () => {
  const { env, tracker } = freshEnv();
  const errs: string[] = [];
  const { bd } = recordingBd('init');
  const { base, key, close } = await start({ ctx: buildCtx(env, { err: (l) => errs.push(l) }), bd });
  assert.equal((await fetch(`${base}/api/health`, { headers: { 'x-strand-key': key } })).status, 200);
  await close();
  assert.ok(errs.some((l) => l.includes(tracker) && /Beads could not make the tracker\. Boom\./.test(l)), errs.join('\n'));
});

test('the app server never creates a tracker the config named; it says the tracker is missing', async () => {
  const env = sandboxEnv();
  rmSync(join(env.STRAND_WORKSPACE!, 'tracker', '.beads'), { recursive: true });
  const errs: string[] = [];
  const { bd, calls } = recordingBd();
  const { close } = await start({ ctx: buildCtx(env, { err: (l) => errs.push(l) }), bd });
  await close();
  assert.deepEqual(calls, []);
  assert.ok(errs.some((l) => l.includes(join(env.STRAND_WORKSPACE!, 'tracker')) && /no \.beads/.test(l)), errs.join('\n'));
});

test('the app server lists the session host terminals: none, and no host starts for a list', async () => {
  const env = sandboxEnv();
  const { base, key, close } = await start({ ctx: buildCtx(env), hostRoot: join(env.STRAND_WORKSPACE!, 'no-root') });
  const list = await fetch(`${base}/api/terminals`, { headers: { 'x-strand-key': key } });
  assert.deepEqual(await list.json(), { available: true, terminals: [] });
  await close();
  assert.equal(existsSync(hostFile(dirname(configPath(process.platform, env, homeDir(env))))), false);
});

test('a port in use says a cockpit may be running, and does not suggest a second server', async () => {
  const ctx = buildCtx(sandboxEnv());
  const first = await start({ ctx });
  try {
    await assert.rejects(startAppServer({ ctx, token: newToken(), port: first.port }), (e: Error) => {
      assert.equal(e.message, `Port ${first.port} is in use. Strand may be running already.`);
      return true;
    });
  } finally {
    await first.close();
  }
});

test('Host and Origin are validated against the listening port', async () => {
  const { key, port, close } = await start({ ctx: buildCtx(sandboxEnv()) });
  // fetch() refuses to override Host, so use node:http.
  const get = (headers: Record<string, string>) =>
    new Promise<{ status: number; json: () => unknown }>((resolve, reject) => {
      httpGet(`http://127.0.0.1:${port}/api/health`, { headers: { 'x-strand-key': key, ...headers }, agent: false }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, json: () => JSON.parse(body) }));
      }).on('error', reject);
    });
  assert.equal((await get({})).status, 200);
  assert.equal((await get({ host: `localhost:${port}` })).status, 200);
  assert.equal((await get({ origin: `http://localhost:${port}` })).status, 200);
  const badHost = await get({ host: 'evil.example:80' });
  assert.equal(badHost.status, 403);
  assert.deepEqual(badHost.json(), { error: 'This address is not allowed.' });
  const badPort = await get({ host: `127.0.0.1:${Number(port) + 1}` });
  assert.equal(badPort.status, 403);
  const badOrigin = await get({ origin: 'http://127.0.0.1:1' });
  assert.equal(badOrigin.status, 403);
  assert.deepEqual(badOrigin.json(), { error: 'This page is not allowed.' });
  await close();
});

test('a 500 is logged without the query string and replies with a generic body', async () => {
  const errs: string[] = [];
  const ctx = { ...buildCtx(sandboxEnv()), err: (l: string) => errs.push(l) };
  const s = await createServer({
    ctx,
    token: TOKEN,
    allowedHosts: 'any',
    routes: (a) => {
      a.get('/api/boom', async () => {
        throw new Error('kaboom');
      });
    },
  });
  const r = await s.inject({ url: `/api/boom?key=${TOKEN}`, headers: { 'x-strand-key': TOKEN } });
  assert.equal(r.statusCode, 500);
  assert.deepEqual(r.json(), { error: 'Something went wrong in Strand. Try again, or restart Strand.' });
  assert.deepEqual(errs, ['cockpit: GET /api/boom failed: kaboom']);
  await s.close();
});

test('Fastify 4xx errors pass through instead of becoming 500', async () => {
  const s = await createServer({
    ctx: buildCtx(sandboxEnv()),
    token: TOKEN,
    allowedHosts: 'any',
    routes: (a) => {
      a.post('/api/echo', async (req) => req.body);
    },
  });
  const h = { 'x-strand-key': TOKEN, 'content-type': 'application/json' };
  const bad = await s.inject({ method: 'POST', url: '/api/echo', headers: h, payload: '{nope' });
  assert.equal(bad.statusCode, 400);
  assert.equal(typeof bad.json().error, 'string');
  const missing = await s.inject({ url: '/api/nothing', headers: h });
  assert.equal(missing.statusCode, 404);
  await s.close();
});

test('Host matching is case-insensitive and a hosts list is enforced (fails closed)', async () => {
  const s = await createServer({ ctx: buildCtx(sandboxEnv()), token: TOKEN, allowedHosts: ['127.0.0.1:1234'] });
  const h = { 'x-strand-key': TOKEN };
  assert.equal((await s.inject({ url: '/api/health', headers: { ...h, host: '127.0.0.1:1234' } })).statusCode, 200);
  assert.equal((await s.inject({ url: '/api/health', headers: { ...h, host: 'LOCALHOST:1234' } })).statusCode, 403);
  const t = await createServer({ ctx: buildCtx(sandboxEnv()), token: TOKEN, allowedHosts: ['localhost:1234'] });
  assert.equal((await t.inject({ url: '/api/health', headers: { ...h, host: 'LocalHost:1234' } })).statusCode, 200);
  const empty = await createServer({ ctx: buildCtx(sandboxEnv()), token: TOKEN, allowedHosts: [] });
  assert.equal((await empty.inject({ url: '/api/health', headers: h })).statusCode, 403);
  await s.close();
  await t.close();
  await empty.close();
});

test('framing is refused: pages, static assets, 401s and API replies carry X-Frame-Options DENY', async () => {
  const ui = tmpDir('strand-ui-');
  writeFileSync(join(ui, 'index.html'), '<h1>cockpit ui</h1>');
  writeFileSync(join(ui, 'app.js'), 'console.log(1)');
  const board = { cards: [], wip: { build: 0, review: 0, limits: { build: 3, review: 3 } } };
  const model = { board: async () => board, invalidate: () => {} } as never;
  const s = await createServer({ ctx: buildCtx(sandboxEnv()), token: TOKEN, uiDir: ui, allowedHosts: 'any', model });
  const h = { cookie: `strand_key=${TOKEN}` };
  for (const url of ['/', '/app.js', '/some/client/route']) {
    for (const headers of [h, {}]) {
      const r = await s.inject({ url, headers });
      assert.equal(r.headers['x-frame-options'], 'DENY', url);
      assert.equal(r.headers['content-security-policy'], "frame-ancestors 'none'", url);
    }
  }
  const api = await s.inject({ url: '/api/board', headers: h });
  assert.equal(api.statusCode, 200);
  assert.equal(api.headers['x-frame-options'], 'DENY');
  await s.close();
  const nb = await app(join(tmpdir(), 'strand-no-such-ui-dir'));
  const page = await nb.inject({ url: '/', headers: h });
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal(page.headers['content-security-policy'], "frame-ancestors 'none'");
  await nb.close();
});

test('UI not built: the page and the app server both say exactly how to build it', async () => {
  const hint = `The cockpit is not built yet. Run: cd "${REPO_ROOT}" && npm run build:ui`;
  assert.equal(uiNotBuiltHint(), hint);
  assert.ok(!REPO_ROOT.endsWith('/') && !REPO_ROOT.endsWith('\\'));
  const s = await app(join(tmpdir(), 'strand-no-such-ui-dir'));
  const r = await s.inject({ url: '/', headers: { cookie: `strand_key=${TOKEN}` } });
  const text = r.body.replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  assert.ok(text.includes(hint), r.body);
  await s.close();

  const errs: string[] = [];
  const ctx = { ...buildCtx(sandboxEnv()), err: (l: string) => errs.push(l) };
  const { close } = await start({ ctx, uiDir: join(tmpdir(), 'strand-no-such-ui-dir') });
  await close();
  assert.deepEqual(errs, [hint]);
  const ui = tmpDir('strand-ui-');
  writeFileSync(join(ui, 'index.html'), '<h1>ui</h1>');
  const built = await start({ ctx, uiDir: ui });
  await built.close();
  assert.equal(errs.length, 1, 'no hint when built');
});

// --- ADR 0036: the single-instance routes went with strand cockpit ---

const cookie = { cookie: `strand_key=${TOKEN}` };

test('there is no /api/ping and no /api/quit, even with the key', async () => {
  const s = await createServer({ ctx: buildCtx(sandboxEnv()), token: TOKEN, allowedHosts: 'any' });
  assert.equal((await s.inject({ url: '/api/ping', headers: cookie })).statusCode, 404);
  for (const method of ['GET', 'POST'] as const) {
    assert.equal((await s.inject({ method, url: '/api/quit', headers: cookie })).statusCode, 404, method);
  }
  // Behind the key like any other API path.
  assert.equal((await s.inject({ url: '/api/ping' })).statusCode, 401);
  await new Promise((res) => setTimeout(res, 10));
  await s.close();
});

test('creating the server prints no Fastify deprecation warning', async () => {
  // Fastify prints each deprecation once per process, so check in a fresh one.
  const { spawnSync } = await import('node:child_process');
  const script = [
    "import { buildCtx } from './src/cli/ctx.ts';",
    "import { createServer } from './src/cockpit/server.ts';",
    "const app = await createServer({ ctx: buildCtx(JSON.parse(process.env.CTX_ENV)), token: 'a'.repeat(64), uiDir: '/nonexistent', allowedHosts: 'any' });",
    "await app.ready(); await app.close();",
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: REPO_ROOT,
    env: { ...baseEnv(), CTX_ENV: JSON.stringify(sandboxEnv()) },
    encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /FSTDEP|DeprecationWarning|FastifyWarning/);
});
