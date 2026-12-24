import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { baseEnv } from './fixtures/env.ts';
import { buildCtx, type Ctx } from '../src/cli/ctx.ts';
import { createServer } from '../src/cockpit/server.ts';
import type { SetupDeps } from '../src/cockpit/setup-routes.ts';
import { MINIMUM_VERSIONS, isRequired, TOOL_NAMES, type ToolName, type ToolState } from '../src/core/tools.ts';
import type { OfferedTool } from '../src/core/offered.ts';
import { beadMode } from '../src/core/worktree.ts';
import { tmpDir } from './fixtures/tmp.ts';

const TOKEN = 'f'.repeat(64);
const H = { 'x-strand-key': TOKEN };
const HOST = '127.0.0.1:4100';

/** GitButler mode, so that `but` is one of the tools it needs. */
const CONFIG = '{"branches":"gitbutler"}\n';

function sandbox() {
  const ws = tmpDir('strand-cockpit-setup-');
  const cfgDir = join(ws, 'cfg');
  mkdirSync(cfgDir);
  mkdirSync(join(ws, 'tracker'));
  const path = join(cfgDir, 'config.json');
  writeFileSync(path, CONFIG);
  const env: NodeJS.ProcessEnv = { ...baseEnv(), STRAND_WORKSPACE: ws, STRAND_CONFIG_DIR: cfgDir, HOME: ws, USERPROFILE: ws, XDG_CONFIG_HOME: join(ws, 'xdg'), APPDATA: join(ws, 'xdg') };
  for (const k of ['STRAND_GITEA_URL', 'STRAND_GITEA_TOKEN', 'STRAND_CLAUDE_PATH', 'STRAND_BUT_PATH', 'STRAND_GH_PATH']) delete env[k];
  // A copy of a Windows environment has `Path`. A test that sets PATH would add a second one, which no real environment has.
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  if (key && key !== 'PATH') {
    env.PATH = env[key];
    delete env[key];
  }
  const ctx: Ctx = buildCtx(env, { out: () => {}, err: () => {} });
  return { ws, path, ctx };
}

/** A machine where `missing` tools are missing and `old` ones too old; the rest are fine. */
function machine(missing: ToolName[] = [], old: ToolName[] = []) {
  const state = new Map<ToolName, ToolState>();
  for (const name of TOOL_NAMES) {
    const base = { name, min: MINIMUM_VERSIONS[name], required: isRequired(name, 'gitbutler') };
    state.set(
      name,
      missing.includes(name)
        ? { ...base, status: 'missing' }
        : old.includes(name)
          ? { ...base, status: 'old', found: '0.0.1', path: `/bin/${name}` }
          : { ...base, status: 'ok', found: MINIMUM_VERSIONS[name], path: `/bin/${name}` },
    );
  }
  return state;
}

type Installed = { tool: OfferedTool; finish: (r: { path: string } | Error) => void };

/** Deps whose installs wait until the test finishes them. */
function fakes(state: Map<ToolName, ToolState>) {
  const installs: Installed[] = [];
  const deps: SetupDeps = {
    probe: async () => [...state.values()],
    install: (tool, log) =>
      new Promise((resolve, reject) => {
        log(`installing ${tool}`);
        installs.push({
          tool,
          finish: (r) => {
            if (r instanceof Error) return reject(r);
            const s = state.get(tool)!;
            state.set(tool, { ...s, status: 'ok', found: MINIMUM_VERSIONS[tool], path: r.path });
            resolve({ path: r.path, found: MINIMUM_VERSIONS[tool] });
          },
        });
      }),
  };
  return { deps, installs };
}

async function server(ctx: Ctx, setup: SetupDeps, allowedHosts: string[] | 'any' = 'any') {
  return createServer({ ctx, token: TOKEN, allowedHosts, setup });
}

const settle = () => new Promise((r) => setImmediate(r));

test('GET /api/setup lists each tool, the offers with their licence links, and whether setup is needed', async () => {
  const { ctx } = sandbox();
  const s = await server(ctx, fakes(machine(['but'])).deps);
  const r = await s.inject({ url: '/api/setup', headers: H });
  assert.equal(r.statusCode, 200);
  const body = r.json();
  assert.deepEqual(body.tools.map((t: ToolState) => t.name), [...TOOL_NAMES]);
  assert.equal(body.ready, false);
  const but = body.offers.find((o: { tool: string }) => o.tool === 'but');
  assert.match(but.licence.url, /^https:\/\//);
  assert.equal(typeof but.action, 'string');
  assert.equal(but.available, true);
  assert.equal(but.plan, undefined, 'the plan stays on the server');
  await s.close();
});

test('GET /api/setup is ready when every required tool is ok, even with gh missing', async () => {
  const { ctx } = sandbox();
  const s = await server(ctx, fakes(machine(['gh'])).deps);
  assert.equal((await s.inject({ url: '/api/setup', headers: H })).json().ready, true);
  await s.close();
});

test('AT-6 no consent, an unknown tool, a bad body or an installed tool: 400 or 409, and nothing runs', async () => {
  const { ctx } = sandbox();
  const { deps, installs } = fakes(machine(['claude'], ['but']));
  const s = await server(ctx, deps);
  const post = (payload: unknown) => s.inject({ method: 'POST', url: '/api/setup/install', headers: H, payload: payload as object });
  for (const payload of [{ tool: 'claude' }, { tool: 'claude', consent: false }, { tool: 'claude', consent: 'yes' }]) {
    const r = await post(payload);
    assert.equal(r.statusCode, 400, JSON.stringify(payload));
    assert.match(r.json().error, /Accept the licence first/);
  }
  for (const payload of [{ tool: 'git', consent: true }, { tool: '__proto__', consent: true }, { tool: 'rm -rf /', consent: true }]) {
    const r = await post(payload);
    assert.equal(r.statusCode, 400, JSON.stringify(payload));
    assert.doesNotMatch(r.body, /rm -rf/, 'an unknown tool name is never echoed');
  }
  assert.equal((await post([1, 2])).statusCode, 400);
  // Installed at any version: an old but gets its upgrade instruction, not an install.
  const old = await post({ tool: 'but', consent: true });
  assert.equal(old.statusCode, 409);
  assert.match(old.json().error, /installed already/);
  assert.match(old.json().error, /but update/);
  const ok = await post({ tool: 'gh', consent: true });
  assert.equal(ok.statusCode, 409);
  assert.equal(installs.length, 0);
  await s.close();
});

test('AT-7 a second install while one runs answers 409', async () => {
  const { ctx } = sandbox();
  const { deps, installs } = fakes(machine(['claude', 'gh']));
  const s = await server(ctx, deps);
  const first = await s.inject({ method: 'POST', url: '/api/setup/install', headers: H, payload: { tool: 'claude', consent: true } });
  assert.equal(first.statusCode, 202);
  assert.equal(first.json().install.state, 'running');
  const second = await s.inject({ method: 'POST', url: '/api/setup/install', headers: H, payload: { tool: 'gh', consent: true } });
  assert.equal(second.statusCode, 409);
  assert.match(second.json().error, /is being installed/);
  assert.equal(installs.length, 1);
  installs[0]!.finish(new Error('stop'));
  await settle();
  await s.close();
});

test('AT-10 a failed install shows its reason and log, and the tool stays missing', async () => {
  const { ctx, path } = sandbox();
  const { deps, installs } = fakes(machine(['but']));
  const s = await server(ctx, deps);
  await s.inject({ method: 'POST', url: '/api/setup/install', headers: H, payload: { tool: 'but', consent: true } });
  installs[0]!.finish(new Error('the GitButler installer exited with code 3'));
  await settle();
  const r = await s.inject({ url: '/api/setup/install/but', headers: H });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().state, 'failed');
  assert.match(r.json().error, /exited with code 3/);
  assert.deepEqual(r.json().log, ['installing but']);
  const setup = (await s.inject({ url: '/api/setup', headers: H })).json();
  assert.equal(setup.tools.find((t: ToolState) => t.name === 'but').status, 'missing');
  assert.equal(setup.install.state, 'failed');
  assert.equal(readFileSync(path, 'utf8'), CONFIG, 'nothing saved');
  // The tool can be tried again.
  const again = await s.inject({ method: 'POST', url: '/api/setup/install', headers: H, payload: { tool: 'but', consent: true } });
  assert.equal(again.statusCode, 202);
  installs[1]!.finish(new Error('again'));
  await settle();
  await s.close();
});

test('AT-11 a finished install saves the absolute path to the config and puts its folder on PATH', async () => {
  const { ctx, path, ws } = sandbox();
  const exe = join(ws, 'tools', 'gh', 'bin', 'gh');
  mkdirSync(join(ws, 'tools', 'gh', 'bin'), { recursive: true });
  writeFileSync(exe, '');
  const { deps, installs } = fakes(machine(['gh']));
  const s = await server(ctx, deps);
  await s.inject({ method: 'POST', url: '/api/setup/install', headers: H, payload: { tool: 'gh', consent: true } });
  installs[0]!.finish({ path: exe });
  await settle();
  const r = (await s.inject({ url: '/api/setup/install/gh', headers: H })).json();
  assert.equal(r.state, 'done', JSON.stringify(r));
  assert.equal(r.path, exe);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { branches: 'gitbutler', ghPath: exe });
  assert.equal(ctx.config.ghPath, exe);
  const key = Object.keys(ctx.env).find((k) => k.toUpperCase() === 'PATH')!;
  assert.ok(ctx.env[key]!.split(process.platform === 'win32' ? ';' : ':').includes(join(ws, 'tools', 'gh', 'bin')));
  await s.close();
});

test('GET /api/setup/install/:tool is 404 for an unknown tool or one never installed', async () => {
  const { ctx } = sandbox();
  const s = await server(ctx, fakes(machine()).deps);
  assert.equal((await s.inject({ url: '/api/setup/install/git', headers: H })).statusCode, 404);
  assert.equal((await s.inject({ url: '/api/setup/install/claude', headers: H })).statusCode, 404);
  await s.close();
});

test('AT-12 the setup routes refuse a request with no key cookie or a foreign Origin, and nothing runs', async () => {
  const { ctx } = sandbox();
  const { deps, installs } = fakes(machine(['claude']));
  const s = await server(ctx, deps, [HOST]);
  const payload = { tool: 'claude', consent: true };
  const noKey = await s.inject({ method: 'POST', url: '/api/setup/install', headers: { host: HOST }, payload });
  assert.equal(noKey.statusCode, 401);
  const foreign = await s.inject({ method: 'POST', url: '/api/setup/install', headers: { ...H, host: HOST, origin: 'http://evil.example' }, payload });
  assert.equal(foreign.statusCode, 403);
  assert.equal((await s.inject({ url: '/api/setup', headers: { host: HOST } })).statusCode, 401);
  assert.equal(installs.length, 0);
  await s.close();
});

test('AT-5 GitButler cannot be chosen while it is missing: Settings refuses, nothing is installed, and the choice stays', async () => {
  const { ctx, path, ws } = sandbox();
  writeFileSync(path, '{"branches":"worktree"}');
  ctx.config.branches = 'worktree';
  delete ctx.config.butPath;
  ctx.env.PATH = ws; // no but there, on a machine that has one too
  const state = machine(['but']);
  const { deps, installs } = fakes(state);
  const s = await server(ctx, deps);
  const put = (payload: object) => s.inject({ method: 'PUT', url: '/api/settings', headers: H, payload });
  const no = await put({ branches: 'gitbutler', branchPrefix: 'me' });
  assert.equal(no.statusCode, 400);
  assert.match(no.json().fields.branches, /not installed/);
  assert.equal(readFileSync(path, 'utf8'), '{"branches":"worktree"}', 'nothing of the change is saved');
  assert.equal(ctx.config.branches, 'worktree');
  assert.equal(installs.length, 0);
  // Installed where only setup finds it, as the Windows installer leaves it: its place is saved with the choice.
  const exe = join(ws, 'GitButler', 'but.exe');
  mkdirSync(join(ws, 'GitButler'));
  writeFileSync(exe, '');
  state.set('but', { ...state.get('but')!, status: 'ok', path: exe });
  assert.equal((await put({ branches: 'gitbutler' })).statusCode, 200);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { branches: 'gitbutler', butPath: exe });
  assert.equal(ctx.config.branches, 'gitbutler');
  assert.ok(ctx.env.PATH!.split(delimiter).includes(join(ws, 'GitButler')), 'the terminals find it');
  assert.equal((await put({ branches: 'worktree' })).statusCode, 200, 'and back, at any time');
  assert.equal(ctx.config.branches, 'worktree');
  await s.close();
});

test('AT-3 with git worktrees setup is ready without GitButler', async () => {
  const { ctx } = sandbox();
  ctx.config.branches = 'worktree';
  ctx.env.PATH = '';
  const s = await server(ctx, {});
  const { tools } = (await s.inject({ url: '/api/setup', headers: H })).json() as { tools: ToolState[] };
  assert.equal(tools.find((t) => t.name === 'but')!.required, false);
  await s.close();
});

/** Git worktrees in force, no GitButler, and its install begun with the pick. */
async function installing() {
  const { ctx, path, ws } = sandbox();
  writeFileSync(path, '{"branches":"worktree"}');
  ctx.config.branches = 'worktree';
  delete ctx.config.butPath;
  ctx.env.PATH = ws;
  ctx.beads.listAll = async () => [];
  const { deps, installs } = fakes(machine(['but']));
  const s = await server(ctx, deps);
  const send = (method: 'PUT' | 'POST', url: string, payload?: object) => s.inject({ method, url, headers: H, payload });
  const exe = join(ws, 'but');
  writeFileSync(exe, '');
  const r = await send('POST', '/api/setup/install', { tool: 'but', consent: true, choose: true });
  assert.equal(r.statusCode, 202);
  return {
    ctx, s, send,
    finish: async (e?: Error) => (installs[0]!.finish(e ?? { path: exe }), await settle(), await settle()),
    seen: async () => (await s.inject({ url: '/api/setup', headers: H })).json().install as { state: string; chosen?: boolean },
    branches: () => (JSON.parse(readFileSync(path, 'utf8')) as { branches: string }).branches,
  };
}

test('GitButler picked and installed is saved by the server, so leaving the page loses nothing', async () => {
  const t = await installing();
  assert.deepEqual([(await t.seen()).chosen, t.branches()], [true, 'worktree'], 'not before it is there');
  await t.finish();
  assert.equal((await t.seen()).state, 'done');
  assert.equal(t.branches(), 'gitbutler');
  assert.equal(t.ctx.config.branches, 'gitbutler');
  await t.s.close();
});

test('git worktrees picked again during the install stay, and GitButler can be picked once more', async () => {
  const t = await installing();
  assert.equal((await t.send('PUT', '/api/settings', { 'wip.build': 2 })).statusCode, 200);
  assert.equal((await t.seen()).chosen, true, 'another setting changes nothing');
  assert.equal((await t.send('PUT', '/api/settings', { branches: 'worktree' })).statusCode, 200);
  assert.equal((await t.seen()).chosen, undefined);
  await t.finish();
  assert.equal(t.branches(), 'worktree');
  assert.equal((await t.send('POST', '/api/setup/install/but/choose')).statusCode, 409, 'nothing is being installed');
  await t.s.close();

  const u = await installing();
  await u.send('PUT', '/api/settings', { branches: 'worktree' });
  assert.equal((await u.send('POST', '/api/setup/install/but/choose')).statusCode, 200);
  await u.finish();
  assert.equal(u.branches(), 'gitbutler');
  await u.s.close();
});

test('branches emptied with null take back a GitButler that is being installed, as an empty text does', async () => {
  for (const none of ['', null]) {
    const t = await installing();
    assert.equal((await t.send('PUT', '/api/settings', { branches: none })).statusCode, 200);
    await t.finish();
    assert.equal(t.branches(), 'worktree');
    await t.s.close();
  }
});

test('of two saves at once the later one stays, also when the first has to wait for the beads', async () => {
  const t = await installing();
  t.ctx.config.branches = 'gitbutler';
  let go!: () => void;
  const slow = new Promise<void>((r) => (go = r));
  let calls = 0;
  t.ctx.beads.listAll = async () => (calls++ === 0 && (await slow), []);
  const first = t.send('PUT', '/api/settings', { branches: 'worktree', 'wip.build': 5 });
  await new Promise((r) => setTimeout(r, 30));
  const second = t.send('PUT', '/api/settings', { 'wip.build': 7 });
  await new Promise((r) => setTimeout(r, 30));
  go();
  await Promise.all([first, second]);
  assert.equal(t.ctx.config.wip.build, 7);
  await t.finish();
  await t.s.close();
});

test('an install that fails saves no choice, and the page can still say what was picked', async () => {
  const t = await installing();
  await t.finish(new Error('no network'));
  assert.deepEqual([(await t.seen()).state, (await t.seen()).chosen, t.branches()], ['failed', true, 'worktree']);
  await t.s.close();
});

test('AT-6 a switch in Settings first writes down how each bead in progress began, also one from before the update', async () => {
  for (const [first, then] of [['gitbutler', 'worktree'], ['worktree', 'gitbutler']] as const) {
    const { ctx, path } = sandbox();
    writeFileSync(path, JSON.stringify({ branches: first }));
    ctx.config.branches = first;
    ctx.config.butPath = process.execPath;
    const bead = (id: string, status: string) => ({ id, title: id, status, priority: 2, issue_type: 'task', labels: [], dependencies: [] });
    const [now, later] = [bead('t-1', 'in_progress'), bead('t-2', 'open')];
    ctx.beads.listAll = async () => [now, later];
    const s = await server(ctx, fakes(machine()).deps);
    assert.equal((await s.inject({ method: 'PUT', url: '/api/settings', headers: H, payload: { branches: then } })).statusCode, 200);
    ctx.config.butPath = process.execPath;
    assert.deepEqual([beadMode(ctx.config, now), beadMode(ctx.config, later)], [first, then]);
    await s.close();
  }
});
