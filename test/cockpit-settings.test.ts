import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { baseEnv } from './fixtures/env.ts';
import { buildCtx, type Ctx } from '../src/cli/ctx.ts';
import { createServer } from '../src/cockpit/server.ts';
import { Model } from '../src/cockpit/model.ts';
import { tmpDir } from './fixtures/tmp.ts';

const TOKEN = 'd'.repeat(64);
const H = { 'x-strand-key': TOKEN };
const HOST = '127.0.0.1:4100';

/** A sandboxed workspace and config folder; the config file starts as `file`. */
function sandbox(file: unknown = { wip: { build: 3, review: 3, mode: 'warn' } }, extra: NodeJS.ProcessEnv = {}) {
  const ws = tmpDir('strand-cockpit-settings-');
  const cfgDir = join(ws, 'cfg');
  mkdirSync(cfgDir);
  mkdirSync(join(ws, 'tracker'));
  const path = join(cfgDir, 'config.json');
  writeFileSync(path, JSON.stringify(file, null, 2) + '\n');
  const env: NodeJS.ProcessEnv = { ...baseEnv(), STRAND_WORKSPACE: ws, STRAND_CONFIG_DIR: cfgDir, HOME: ws, USERPROFILE: ws, XDG_CONFIG_HOME: join(ws, 'xdg'), APPDATA: join(ws, 'xdg'), ...extra };
  delete env.STRAND_GITEA_URL;
  delete env.STRAND_GITEA_TOKEN;
  // No bd: the model lists no beads.
  const ctx: Ctx = { ...buildCtx(env, { out: () => {}, err: () => {} }), beads: { listAll: async () => [] } as unknown as Ctx['beads'] };
  return { ws, path, ctx };
}

async function server(ctx: Ctx, allowedHosts: string[] | 'any' = 'any') {
  return createServer({ ctx, token: TOKEN, allowedHosts, model: new Model(ctx, { github: () => ({}) as never }) });
}

test('AT-1 GET /api/settings lists every value and whether a Gitea token is present', async () => {
  const { ctx, path } = sandbox();
  const s = await server(ctx);
  const r = await s.inject({ url: '/api/settings', headers: H });
  assert.equal(r.statusCode, 200);
  const body = r.json();
  assert.equal(body.path, path);
  assert.equal(body.fields.length, 22);
  assert.equal(body.giteaToken, false);
  // The workspace is set by STRAND_WORKSPACE in this sandbox.
  assert.equal(body.fields.find((f: { key: string }) => f.key === 'workspaceRoot').envVar, 'STRAND_WORKSPACE');
  await s.close();
});

test('AT-3 an invalid value answers 400 naming the field and leaves the file byte-identical', async () => {
  const { ctx, path } = sandbox();
  const before = readFileSync(path, 'utf8');
  const s = await server(ctx);
  for (const payload of [{ 'wip.mode': 'x' }, { 'cockpit.maxSessions': 0 }, { claudeModel: 'bad model' }, { claudePermissionMode: 'yolo' }, { 'wip.build': 'three' }]) {
    const r = await s.inject({ method: 'PUT', url: '/api/settings', headers: H, payload });
    assert.equal(r.statusCode, 400, JSON.stringify(payload));
    const key = Object.keys(payload)[0] as string;
    assert.equal(typeof r.json().fields[key], 'string', key);
    assert.equal(readFileSync(path, 'utf8'), before);
  }
  await s.close();
});

test('AT-6 a PUT with an unknown key, or a body that is not an object, answers 400 and writes nothing', async () => {
  const { ctx, path } = sandbox();
  const before = readFileSync(path, 'utf8');
  const s = await server(ctx);
  for (const payload of [{ 'wip.build': 4, evil: 1 }, [1], 'x']) {
    const r = await s.inject({ method: 'PUT', url: '/api/settings', headers: { ...H, 'content-type': 'application/json' }, payload: JSON.stringify(payload) });
    assert.equal(r.statusCode, 400, JSON.stringify(payload));
    assert.ok(!r.body.includes('evil'));
  }
  assert.equal(readFileSync(path, 'utf8'), before);
  await s.close();
});

test('AT-7 a PUT with no key, or from a foreign Origin, is refused and writes nothing', async () => {
  const { ctx, path } = sandbox();
  const before = readFileSync(path, 'utf8');
  const s = await server(ctx, [HOST]);
  const payload = { 'wip.build': 9 };
  const noKey = await s.inject({ method: 'PUT', url: '/api/settings', headers: { host: HOST }, payload });
  assert.equal(noKey.statusCode, 401);
  const foreign = await s.inject({ method: 'PUT', url: '/api/settings', headers: { ...H, host: HOST, origin: 'http://evil.example' }, payload });
  assert.equal(foreign.statusCode, 403);
  const noKeyGet = await s.inject({ url: '/api/settings', headers: { host: HOST } });
  assert.equal(noKeyGet.statusCode, 401);
  assert.equal(readFileSync(path, 'utf8'), before);
  await s.close();
});

test('AT-8 a saved wip.build shows in GET /api/board without a restart; restart values stay as started and are marked', async () => {
  const { ctx, path } = sandbox();
  const s = await server(ctx);
  const board = async () => (await s.inject({ url: '/api/board', headers: H })).json();
  assert.equal((await board()).wip.limits.build, 3);
  const r = await s.inject({ method: 'PUT', url: '/api/settings', headers: H, payload: { 'wip.build': 5, 'cockpit.maxSessions': 7, docsRepo: join(ctx.config.workspaceRoot, 'other') } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().fields.find((f: { key: string }) => f.key === 'wip.build').effective, 5);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).wip, { build: 5, review: 3, mode: 'warn' });
  assert.equal((await board()).wip.limits.build, 5);
  assert.equal(ctx.config.cockpit.maxSessions, 7);
  // The docs folder is read when the cockpit starts: the running server keeps its own, and says so until it is changed back.
  const waits = (r: { json: () => { fields: { key: string; waits?: true }[] } }) => r.json().fields.filter((f) => f.waits).map((f) => f.key);
  assert.equal(ctx.config.docsRepo, join(ctx.config.workspaceRoot, 'docs'));
  assert.deepEqual(waits(r), ['docsRepo']);
  assert.deepEqual(waits(await s.inject({ url: '/api/settings', headers: H })), ['docsRepo']);
  assert.deepEqual(waits(await s.inject({ method: 'PUT', url: '/api/settings', headers: H, payload: { docsRepo: '' } })), []);
  await s.close();
});

test('a malformed config file answers 409 and is not overwritten', async () => {
  const { ctx, path } = sandbox();
  const s = await server(ctx);
  writeFileSync(path, '{ broken');
  const r = await s.inject({ method: 'PUT', url: '/api/settings', headers: H, payload: { 'wip.build': 4 } });
  assert.equal(r.statusCode, 409);
  assert.match(r.json().error, /Malformed config file/);
  assert.equal(readFileSync(path, 'utf8'), '{ broken');
  await s.close();
});

test('a value of the file that Strand cannot use: another save is refused before the write, and it can be corrected here', async () => {
  const { ctx, path } = sandbox({ wip: { mode: 'shout' }, branches: 'worktree' }, { STRAND_WIP_MODE: 'warn' });
  delete ctx.env.STRAND_WIP_MODE; // the app started before the file was changed
  const s = await server(ctx);
  const put = (payload: object) => s.inject({ method: 'PUT', url: '/api/settings', headers: H, payload });
  type F = { key: string; bad?: string; file?: unknown; effective?: unknown };
  const bad = (r: { json: () => { fields: F[] } }) => Object.fromEntries(r.json().fields.filter((f) => f.bad).map((f) => [f.key, f.bad]));
  const seen = await s.inject({ url: '/api/settings', headers: H });
  assert.equal(seen.statusCode, 200, 'the page can still be used');
  assert.deepEqual(bad(seen), { 'wip.mode': 'must be one of warn, refuse' });
  const mode = (seen.json().fields as F[]).find((f) => f.key === 'wip.mode')!;
  assert.deepEqual([mode.file, mode.effective], ['shout', 'warn']);

  const before = readFileSync(path, 'utf8');
  const other = await put({ tray: 'off' });
  assert.equal(other.statusCode, 400);
  assert.match(other.json().error, /^When a limit is reached is "shout" in the config file/);
  assert.equal(readFileSync(path, 'utf8'), before, 'nothing is written when the answer is no');
  assert.equal(ctx.config.tray, 'on');

  // Two of them: one is corrected at a time.
  writeFileSync(path, JSON.stringify({ wip: { mode: 'shout' }, claudePermissionMode: 'yolo', cockpit: { maxSessions: 0 } }));
  const one = await put({ 'wip.mode': 'refuse' });
  assert.equal(one.statusCode, 200, one.body);
  assert.deepEqual(Object.keys(bad(one)), ['claudePermissionMode', 'cockpit.maxSessions']);
  assert.equal((await put({ claudePermissionMode: '' })).statusCode, 200);
  const last = await put({ 'cockpit.maxSessions': 6 });
  assert.deepEqual(bad(last), {});
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { wip: { mode: 'refuse' }, cockpit: { maxSessions: 6 } });
  assert.deepEqual([ctx.config.wip.mode, ctx.config.cockpit.maxSessions], ['refuse', 6], 'and all of it applies');
  await s.close();
});

test('a saved path of a tool applies at once, and an emptied one leaves nothing on PATH', async () => {
  const { ctx, ws, path } = sandbox({ branches: 'worktree' });
  const key = Object.keys(ctx.env).find((k) => k.toUpperCase() === 'PATH')!;
  const own = ctx.env[key];
  const exe = join(ws, 'gh');
  writeFileSync(exe, '');
  const s = await server(ctx);
  const put = (ghPath: string) => s.inject({ method: 'PUT', url: '/api/settings', headers: H, payload: { ghPath } });
  assert.equal((await put(exe)).statusCode, 200);
  assert.equal(ctx.env[key], [ws, own].join(delimiter));
  assert.equal((await put('')).statusCode, 200);
  assert.equal(ctx.env[key], own);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { branches: 'worktree' });
  await s.close();
});
