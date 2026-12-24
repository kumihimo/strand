// Who gets git worktrees without a choice of their own, and that the answer stays the same (ADR 0056).
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { main as audit } from '../src/cli/commands/audit.ts';
import { buildCtx } from '../src/cli/ctx.ts';
import { startAppServer } from '../src/cockpit/app-server.ts';
import { appTrackerDir, configPath, isFirstRun, legacyConfigPath, loadConfig } from '../src/core/config.ts';
import { recordManagerStart, recordStart, sessionsFor } from '../src/core/sessions.ts';
import { saveFirstRun, writeSettings } from '../src/core/settings.ts';
import { loadSnapshot } from '../src/core/snapshot.ts';
import type { BdRun } from '../src/core/tracker.ts';
import { beadMode } from '../src/core/worktree.ts';
import { buildDeps } from '../src/hooks/common.ts';
import { onSessionStart } from '../src/hooks/session.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

const WIN = process.platform === 'win32';
const ROOT = process.getuid?.() === 0;

/** A PC nobody has used Strand on. The folder has a space, as a Windows user name may. */
function pc(over: NodeJS.ProcessEnv = {}) {
  const home = join(tmpDir('strand-first-'), 'Ann Lee');
  const roaming = join(home, 'roaming');
  mkdirSync(roaming, { recursive: true });
  const env: NodeJS.ProcessEnv = { ...baseEnv(), HOME: home, USERPROFILE: home, APPDATA: roaming, XDG_CONFIG_HOME: roaming, XDG_RUNTIME_DIR: join(home, 'run') };
  for (const k of Object.keys(env)) if (k.startsWith('STRAND_')) delete env[k];
  Object.assign(env, over);
  const file = configPath(process.platform, env, home);
  const tracker = appTrackerDir(process.platform, env, home);
  return {
    home, env, file, tracker, opts: { env },
    put: (at: string, text = '') => (mkdirSync(dirname(at), { recursive: true }), writeFileSync(at, text)),
    branches: () => loadConfig({ env }).branches,
    config: () => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>,
  };
}

/** `bd` for a machine without it: `init` makes the folder. */
const bd: BdRun = async (args, o) => {
  if (args[0] === 'init') mkdirSync(join(o.cwd, '.beads'));
  return { code: 0, stdout: '', stderr: '' };
};
async function start(p: ReturnType<typeof pc>, run: BdRun = bd) {
  const said: string[] = [];
  const ctx = buildCtx(p.env, { out: () => {}, err: (l) => said.push(l) });
  await (await startAppServer({ ctx, token: 'a'.repeat(64), port: 0, bd: run })).close();
  return { ctx, said: said.join('\n') };
}

test('AT-1 someone new gets git worktrees, and asking writes nothing', () => {
  const p = pc();
  assert.equal(isFirstRun(p.opts), true);
  assert.equal(p.branches(), 'worktree');
  assert.equal(buildDeps(p.env).branches, 'worktree', 'the hooks');
  assert.equal(buildCtx(p.env).config.branches, 'worktree', 'the CLI and the TUI');
  assert.deepEqual(readdirSync(p.home), ['roaming']);
  assert.deepEqual(readdirSync(join(p.home, 'roaming')), []);
});

test('AT-1 the first start of the app saves the choice, and that alone; later starts and readers agree', async () => {
  const p = pc();
  const { ctx } = await start(p);
  assert.equal(ctx.config.branches, 'worktree');
  assert.deepEqual(p.config(), { branches: 'worktree' });
  assert.ok(existsSync(join(p.tracker, '.beads')), 'and then it makes the tracker');
  assert.deepEqual(readdirSync(dirname(p.file)).filter((f) => f.endsWith('.tmp')), []);
  const text = readFileSync(p.file, 'utf8');
  assert.equal((await start(p)).ctx.config.branches, 'worktree');
  assert.equal(readFileSync(p.file, 'utf8'), text);
  assert.equal(buildDeps(p.env).branches, 'worktree');
  writeSettings({ branchPrefix: 'me' }, p.opts);
  assert.deepEqual(p.config(), { branches: 'worktree', branchPrefix: 'me' });
});

test('AT-1 the choice is on disk before the tracker, so a crash while the tracker is made changes nothing', async () => {
  const p = pc();
  let seen: unknown;
  const { said } = await start(p, async (args, o) => {
    seen ??= p.config().branches;
    if (args[0] === 'init') mkdirSync(join(o.cwd, '.beads'));
    return { code: 1, stdout: '', stderr: 'killed' };
  });
  assert.equal(seen, 'worktree');
  assert.match(said, /could not create the tracker/);
  assert.equal(p.branches(), 'worktree');
});

test('AT-1 the first thing saved by someone new has the choice too, when no app has run', () => {
  const p = pc();
  writeSettings({ 'wip.build': 2 }, p.opts);
  assert.deepEqual(p.config(), { branches: 'worktree', wip: { build: 2 } });
});

test('a hook or a manager chat before the first start is no sign of earlier use', () => {
  const p = pc();
  p.put(join(p.tracker, '.strand', 'bindings', 's.json'), '{}');
  recordManagerStart(p.tracker, { sessionId: '11111111-1111-4111-8111-111111111111', scope: 'workspace' });
  assert.equal(p.branches(), 'worktree');
  assert.equal(saveFirstRun(p.opts), true);
});

test('AT-2 an old config without the setting stays on GitButler, and starting the app leaves it as it is', async () => {
  for (const text of ['{}\n', '{\n  "branchPrefix": "me",\n  "mine": [1]\n}\n', '{"branches":""}']) {
    const p = pc();
    p.put(p.file, text);
    assert.equal(p.branches(), 'gitbutler', text);
    assert.equal(buildDeps(p.env).branches, 'gitbutler');
    assert.equal((await start(p)).ctx.config.branches, 'gitbutler');
    assert.equal(readFileSync(p.file, 'utf8'), text);
  }
});

test('AT-2 someone who used Strand and has no config file stays on GitButler, and no start writes one', async () => {
  const cases: [string, (p: ReturnType<typeof pc>) => void][] = [
    ['the tracker the app made', (p) => mkdirSync(join(p.tracker, '.beads'), { recursive: true })],
    ['a tracker folder the app began', (p) => p.put(join(p.tracker, '.gitignore'))],
    ['state from before the rename', (p) => mkdirSync(join(p.tracker, '.sdlc', 'sessions'), { recursive: true })],
    ['a queue', (p) => p.put(join(dirname(p.file), 'queue.json'), '[]')],
    ['a session host', (p) => p.put(join(dirname(p.file), 'run', 'host.log'))],
    ['a cockpit from a checkout', (p) => mkdirSync(join(dirname(p.file), 'dev'), { recursive: true })],
  ];
  for (const [what, make] of cases) {
    const p = pc();
    make(p);
    assert.equal(p.branches(), 'gitbutler', what);
    assert.equal(buildDeps(p.env).branches, 'gitbutler', what);
    assert.equal((await start(p)).ctx.config.branches, 'gitbutler', what);
    assert.equal(existsSync(p.file), false, what);
    assert.equal((await start(p)).ctx.config.branches, 'gitbutler', `${what}, again`);
  }
});

test('AT-2 a workspace the environment names: a tracker in it is earlier use, and one that is away is no proof of none', () => {
  const used = pc();
  const ws = join(used.home, 'ws');
  used.env.STRAND_WORKSPACE = ws;
  assert.equal(used.branches(), 'gitbutler', 'the folder is not there: its drive may be away');
  mkdirSync(ws);
  assert.equal(used.branches(), 'worktree');
  mkdirSync(join(ws, 'tracker', '.beads'), { recursive: true });
  assert.equal(used.branches(), 'gitbutler');
  // The app's own tracker counts also when a workspace is named later.
  const later = pc();
  mkdirSync(join(later.tracker, '.beads'), { recursive: true });
  later.env.STRAND_WORKSPACE = later.home;
  assert.equal(later.branches(), 'gitbutler');
});

test('AT-2 the config from before the rename is an old config', () => {
  const p = pc();
  p.put(legacyConfigPath(process.platform, p.env, p.home)!, '{"branchPrefix":"me"}');
  assert.equal(isFirstRun(p.opts), false);
  assert.equal(saveFirstRun(p.opts), false);
  assert.equal(p.branches(), 'gitbutler');
  assert.deepEqual(p.config(), { branchPrefix: 'me' });
});

test('AT-2 a bead with a branch or a session stays in GitButler after the update and after a switch', () => {
  const p = pc();
  mkdirSync(join(p.tracker, '.beads'), { recursive: true });
  recordStart(p.tracker, { sessionId: '11111111-1111-4111-8111-111111111111', beadId: 'bd-1' });
  const before = sessionsFor(p.tracker, 'bd-1');
  const begun = { id: 'bd-1', labels: [], status: 'in_progress' };
  const at = () => ({ ...loadConfig(p.opts), workspaceRoot: p.home, butPath: process.execPath });
  assert.equal(beadMode(at(), begun), 'gitbutler');
  writeSettings({ branches: 'worktree' }, p.opts);
  assert.equal(beadMode(at(), begun), 'gitbutler', 'AT-6: it began there, though it has no branch yet');
  assert.equal(beadMode(at(), { id: 'bd-2', labels: ['branch:me/x'], status: 'in_progress' }), 'gitbutler');
  assert.equal(beadMode(at(), { id: 'bd-3', labels: [], status: 'open' }), 'worktree', 'one started after it');
  assert.equal(beadMode(at(), { ...begun, status: 'open' }), 'worktree', 'released to Backlog, it starts anew');
  assert.deepEqual(sessionsFor(p.tracker, 'bd-1'), before);
});

test('an unknown value is ignored with a warning: the next source counts, and without one an old config means GitButler', (t) => {
  const said: string[] = [];
  t.mock.method(console, 'error', (s: string) => void said.push(s));
  const p = pc({ STRAND_BRANCHES: 'svn' });
  assert.equal(p.branches(), 'worktree', 'someone new');
  p.put(p.file, '{"branches":"worktree"}');
  assert.equal(p.branches(), 'worktree', 'the file');
  delete p.env.STRAND_BRANCHES;
  p.put(p.file, '{"branches":"Worktree"}');
  assert.equal(p.branches(), 'gitbutler', 'someone who has a file');
  assert.equal(saveFirstRun(p.opts), false);
  assert.match(said.join('\n'), /STRAND_BRANCHES "svn" is not one of worktree, gitbutler, so it is not used\./);
  assert.match(said.join('\n'), /branches "Worktree" in .*config\.json is not one of/);
  p.env.STRAND_BRANCHES = 'gitbutler';
  p.put(p.file, '{"branches":"worktree"}');
  assert.equal(p.branches(), 'gitbutler', 'the env wins over the file');
});

test('a config that cannot be read is reported, and never written over', () => {
  const p = pc();
  for (const text of ['', '{ nope', '[]']) {
    p.put(p.file, text);
    assert.throws(() => p.branches(), /is not valid JSON/);
    assert.equal(saveFirstRun(p.opts), false);
    assert.throws(() => writeSettings({ 'wip.build': 2 }, p.opts), /is not valid JSON/);
    assert.equal(readFileSync(p.file, 'utf8'), text);
  }
});

test('a config that cannot be saved does not stop the app: it makes no tracker, so the app, the hooks and the CLI agree', async (t) => {
  // The folder is closed, and the tracker folder in it is not.
  const p = pc();
  mkdirSync(p.tracker, { recursive: true });
  const real = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', ((...a: Parameters<typeof real>) => {
    if (dirname(String(a[0])) !== dirname(p.file)) return real(...a);
    throw Object.assign(new Error('closed'), { code: 'EACCES' });
  }) as typeof real);
  syncBuiltinESMExports();
  const back = () => (t.mock.restoreAll(), syncBuiltinESMExports());
  t.after(back);
  const { ctx, said } = await start(p);
  back();
  assert.match(said, /could not save the config, so no tracker was made: closed/);
  assert.equal(existsSync(join(p.tracker, '.beads')), false);
  assert.deepEqual([ctx.config.branches, buildDeps(p.env).branches, buildCtx(p.env).config.branches], ['worktree', 'worktree', 'worktree']);
  assert.equal((await start(p)).ctx.config.branches, 'worktree', 'and so does the next start');
  assert.deepEqual(p.config(), { branches: 'worktree' });
});

test('the first start saves the choice in force, so unsetting STRAND_BRANCHES later moves nobody', async () => {
  const p = pc({ STRAND_BRANCHES: 'gitbutler' });
  await start(p);
  delete p.env.STRAND_BRANCHES;
  assert.equal(p.branches(), 'gitbutler');
  const q = pc({ STRAND_BRANCHES: 'gitbutler' });
  writeSettings({ 'wip.build': 2 }, q.opts);
  delete q.env.STRAND_BRANCHES;
  assert.equal(q.branches(), 'gitbutler');
});

test('a config link whose file is away is an old config', { skip: WIN ? 'needs a file link' : false }, () => {
  const p = pc();
  mkdirSync(dirname(p.file), { recursive: true });
  symlinkSync(join(p.home, 'dotfiles', 'strand.json'), p.file);
  assert.equal(p.branches(), 'gitbutler');
  assert.equal(saveFirstRun(p.opts), false);
});

test('a folder that is closed counts as earlier use', { skip: WIN || ROOT ? 'needs a folder closed by its mode' : false }, () => {
  const p = pc();
  mkdirSync(p.tracker, { recursive: true });
  chmodSync(p.tracker, 0);
  try {
    assert.equal(p.branches(), 'gitbutler');
  } finally {
    chmodSync(p.tracker, 0o700);
  }
});

test('an app that starts between two looks of a reader is no earlier use: the reader sees its choice', (t) => {
  const p = pc();
  const real = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', ((...a: Parameters<typeof real>) => {
    if (a[0] !== p.file || existsSync(p.file)) return real(...a);
    // This read found no file. Before the next look, the app saves the choice and makes its tracker.
    saveFirstRun(p.opts);
    mkdirSync(join(p.tracker, '.beads'), { recursive: true });
    throw Object.assign(new Error('no file'), { code: 'ENOENT' });
  }) as typeof real);
  syncBuiltinESMExports();
  t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports()));
  assert.equal(loadConfig(p.opts).branches, 'worktree');
  assert.ok(existsSync(join(p.tracker, '.beads')));
});

test('a file system without links saves the choice too, and leaves no temp file', (t) => {
  const p = pc();
  t.mock.method(fs, 'linkSync', () => {
    throw Object.assign(new Error('no links here'), { code: 'EPERM', syscall: 'link' });
  });
  syncBuiltinESMExports();
  t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports()));
  assert.equal(saveFirstRun(p.opts), true);
  assert.equal(saveFirstRun(p.opts), false);
  assert.deepEqual(readdirSync(dirname(p.file)), ['config.json']);
  assert.deepEqual(p.config(), { branches: 'worktree' });
});

test('processes that start at once all get git worktrees, and the file is whole', async () => {
  const p = pc();
  const url = (f: string) => JSON.stringify(new URL(`../src/core/${f}.ts`, import.meta.url).href);
  const script = `
    const { saveFirstRun } = await import(${url('settings')});
    const { loadConfig } = await import(${url('config')});
    const { mkdirSync } = await import('node:fs');
    const seen = new Set();
    for (let i = 0; i < 40; i++) seen.add(loadConfig().branches);
    const wrote = saveFirstRun();
    mkdirSync(${JSON.stringify(join(p.tracker, '.beads'))}, { recursive: true });
    for (let i = 0; i < 40; i++) seen.add(loadConfig().branches);
    console.log(JSON.stringify({ wrote, seen: [...seen] }));`;
  const runs = await Promise.all(Array.from({ length: 6 }, () => runWith(process.execPath, ['--input-type=module', '-e', script], { env: p.env })));
  const all = runs.map((r) => (assert.equal(r.code, 0, r.stderr), JSON.parse(r.stdout) as { wrote: boolean; seen: string[] }));
  assert.equal(all.filter((r) => r.wrote).length, 1, 'one wrote it');
  assert.deepEqual(all.map((r) => r.seen), all.map(() => ['worktree']));
  assert.deepEqual(p.config(), { branches: 'worktree' });
});

test('AT-3 a hook of someone new says nothing about GitButler', () => {
  const p = pc();
  const hook = fileURLToPath(new URL('../src/hooks/user-prompt-submit.ts', import.meta.url));
  const r = spawnSync(process.execPath, [hook], { env: p.env, encoding: 'utf8', input: JSON.stringify({ session_id: 's1', cwd: p.home, prompt: 'hello' }) });
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stdout + r.stderr, /gitbutler|\bbut branch|\bbut commit/i);
  assert.equal(existsSync(p.file), false, 'and it saves no choice');
});

test('AT-3 strand audit and SessionStart ask no missing GitButler, also about a repo folder it once ran', async (t) => {
  const p = pc();
  const repo = join(p.home, 'app');
  p.put(join(repo, '.git', 'HEAD'), 'ref: refs/heads/gitbutler/workspace\n');
  const path = process.env.PATH;
  process.env.PATH = '';
  t.after(() => void (process.env.PATH = path));
  const out: string[] = [];
  const ctx = { ...buildCtx(p.env, { out: (l) => out.push(l) }), cwd: repo, beads: { listAll: async () => [] } as never };
  assert.equal(await audit([], ctx), 0);
  assert.deepEqual(out, []);
  const deps = Object.defineProperties(buildDeps(p.env), {
    snapshot: { value: async () => loadSnapshot(ctx.beads) },
    startArchive: { value: () => {} },
    stackHeads: { value: async () => assert.fail('asked but') },
  });
  assert.equal((await onSessionStart({ session_id: 's1', source: 'startup', cwd: repo }, deps, p.env)).systemMessage, undefined);
  // In GitButler mode it is asked, as before.
  let asked = 0;
  Object.defineProperties(deps, { branches: { value: 'gitbutler' }, stackHeads: { value: async () => (asked++, []) } });
  await onSessionStart({ session_id: 's2', source: 'startup', cwd: repo }, deps, p.env);
  assert.equal(asked, 1);
});
