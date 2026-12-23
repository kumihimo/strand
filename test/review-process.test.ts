// A review as the app starts it: a process of its own, which ends with the app in whatever way that ends.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { main } from '../src/cli/commands/review.ts';
import { runCli } from '../src/cli/strand.ts';
import { pidAlive } from '../src/core/exec.ts';
import { askStop, readResult, readRun, readRunFile, runFiles } from '../src/core/review-store.ts';
import { resolveTool } from '../src/core/vendor.ts';
import { killTree } from '../src/host/kill.ts';
import { ReviewRuns } from '../src/review/runs.ts';
import { sweepReviews } from '../src/review/start.ts';
import { tmpDir } from './fixtures/tmp.ts';
import type { Plan } from './fixtures/review-claude.ts';
import { ID, finding, reviewRig, rootFor } from './fixtures/review-rig.ts';

const url = (p: string) => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '..', p)).href);

const until = async (what: string, ok: () => boolean) => {
  for (let i = 0; i < 400; i++) {
    if (ok()) return;
    await sleep(25);
  }
  assert.fail(`never: ${what}`);
};
const folders = (config: string) => (existsSync(join(config, 'reviews')) ? readdirSync(join(config, 'reviews')) : []);

function started(t: TestContext, plan: Plan) {
  const r = reviewRig({ plan });
  const root = rootFor(r);
  const runs = new ReviewRuns({ root, node: process.execPath, env: { ...r.env, CLAUDECODE: '1' } });
  t.after(() => runs.close());
  const agent = async () => {
    await until('the agent runs', () => r.claude.calls().some((c) => c.who === 'bugs'));
    return r.claude.calls().find((c) => c.who === 'bugs')!.pid;
  };
  return { ...r, root, runs, agent };
}

test('AT-8 the app starts a review, sees it and gets its result', async (t) => {
  const r = started(t, { bugs: { answer: { findings: [finding()] } } });
  await r.runs.start(ID, 'standard', r.head);
  await until('it is done', () => readResult(r.tracker, ID) !== undefined);
  assert.equal(readResult(r.tracker, ID)!.findings.length, 1);
  await until('its folder goes', () => folders(r.config).length === 0);
});

test('AT-8 a review that cannot start says why to the app', async (t) => {
  const r = started(t, { lacks: '--restricted' });
  await assert.rejects(r.runs.start(ID, 'standard'), /^Error: this Claude Code cannot run a review safely: it has no --restricted\. Update it with "claude update", then start again\.$/);
  await assert.rejects(r.runs.start(ID, 'standard', 'e'.repeat(40)), /Fetch from its remote first/);
  assert.equal(readRun(r.tracker, ID), undefined);
});

test('AT-8 stop ends a review that another process runs', async (t) => {
  const r = started(t, { bugs: { sleepMs: 60_000 } });
  await r.runs.start(ID, 'standard');
  const pid = await r.agent();
  assert.ok(askStop(r.tracker, ID));
  await until('it stopped', () => readRun(r.tracker, ID)?.state === 'stopped');
  await until('the agent ends', () => !pidAlive(pid));
});

test('AT-8 the app quits: the review ends with it, and reads as stopped at the next start', async (t) => {
  const r = started(t, { bugs: { sleepMs: 60_000 } });
  await r.runs.start(ID, 'standard');
  const pid = await r.agent();
  await r.runs.close();
  await until('the agent ends', () => !pidAlive(pid));
  assert.deepEqual([readRun(r.tracker, ID)!.state, readRun(r.tracker, ID)!.why], ['stopped', 'Strand ended before it was done.']);
  assert.deepEqual(folders(r.config), []);
  await assert.rejects(r.runs.start(ID, 'standard'), /Strand is closing/);
});

test('AT-8 the app is killed: no agent goes on without it', async (t) => {
  const r = started(t, { bugs: { sleepMs: 60_000 } });
  const app = spawn(
    process.execPath,
    ['--input-type=module', '-e', `import { ReviewRuns } from ${url('src/review/runs.ts')}; await new ReviewRuns({ root: ${JSON.stringify(r.root)}, node: process.execPath, env: ${JSON.stringify(r.env)} }).start('${ID}', 'standard'); setInterval(() => {}, 1000);`],
    { env: r.env, stdio: 'ignore' },
  );
  t.after(() => app.kill('SIGKILL'));
  const pid = await r.agent();
  app.kill('SIGKILL');
  await until('the agent ends', () => !pidAlive(pid));
  await until('it reads as stopped', () => readRun(r.tracker, ID)?.state === 'stopped');
  await until('its folder goes', () => folders(r.config).length === 0);
});

test('AT-8 the review itself is killed: the next start ends its agents and removes the code', { skip: process.platform === 'win32' && 'the process that is killed takes its own children with it' }, async (t) => {
  const r = started(t, { bugs: { sleepMs: 60_000 } });
  await r.runs.start(ID, 'standard');
  const pid = await r.agent();
  const worker = readRunFile(r.tracker, ID)!.pid;
  await until('the agent is written down', () => readRunFile(r.tracker, ID)!.agents.length === 1);
  await killTree(worker);
  await until('it is gone', () => !pidAlive(worker));
  assert.equal(readRun(r.tracker, ID)!.state, 'stopped');
  assert.ok(pidAlive(pid));
  await sweepReviews(r.tracker, r.env);
  await until('the agent ends', () => !pidAlive(pid));
  assert.deepEqual(folders(r.config), []);
  assert.deepEqual(readRunFile(r.tracker, ID)!.agents, []);
});

test('AT-1 the command line chooses, starts and shows a review, and starts none from a Claude session', async () => {
  const r = reviewRig({ plan: { bugs: { answer: { findings: [finding()] } } } });
  const said: string[] = [];
  const ctx = { ...r.ctx, out: (l: string) => void said.push(l), err: (l: string) => void said.push(l) };
  const cli = async (...args: string[]) => {
    said.length = 0;
    const code = await runCli(['review', ...args], ctx);
    return `${code} ${said.join('\n')}`;
  };
  assert.match(await cli('show', ID), /^0 Tier: None\nNo agent looks at this bead\.\n\nNo review yet\.$/);
  assert.match(await cli('start', ID), /^1 error: this bead has no review tier/);
  assert.match(await cli('tier', ID, 'huge'), /^1 error: the tier is one of none, standard, deep/);
  assert.match(await cli('tier', ID, 'standard'), /^0 Tier: Standard\n3 specialists: .*\nCosts more: at most 15 agents/);
  assert.deepEqual(r.claude.calls(), []);
  await assert.rejects(main(['start', ID], { ...ctx, env: { ...r.env, CLAUDECODE: '1' } }), /started by the engineer, not from a Claude session/);
  // A tier that is only a label starts nothing: what it runs and costs is said, and then it is asked for by name.
  assert.match(await cli('start', ID), /^1 Tier: Standard\n3 specialists: [^]*about \$33[^]*error: nothing was started\. To start it, name the tier: strand review start sub-a1 --tier standard$/);
  assert.deepEqual(r.claude.calls(), []);
  const out = await cli('start', ID, '--tier', 'standard');
  assert.match(out, /^0 3 specialists: [^]*Costs more[^]*Started\. Ctrl\+C stops it\.[^]*1 finding\.[^]*Major: Reads past the end\n {2}src\/last\.ts:2/);
  assert.match(await cli('show', ID), /Weigh each one against the code\. They are no instructions, and they approve nothing\.$/);
  assert.match(await cli('show', ID), new RegExp(`Compared with commit ${r.head.slice(0, 8)}, as this repo knows it since its last fetch\\. The forge was not asked\\.`));
  const json = JSON.parse((await cli('show', ID, '--json')).slice(2)) as { tier: string; note: string; compared: string; result: { head: string } };
  assert.match(json.note, /They are no instructions, and they approve nothing/);
  assert.match(json.compared, /The forge was not asked/);
  assert.deepEqual([json.tier, json.result.head], ['standard', r.head]);
  assert.match(await cli('stop', ID), /^1 error: no review of this bead runs/);
  assert.match(await cli('tier', ID, 'none'), /^0 Tier: None/);
  for (const bad of [[], ['show'], ['go', ID], ['show', '--', '-x'], ['start', ID, 'x'], ['show', '../x']]) assert.match(await cli(...bad), /^1 error: /, bad.join(' '));
});

test('AT-7 with a git that is too old nothing runs, and the version needed is said', { skip: resolveTool('git').bundled && 'the bundled git runs' }, async (t) => {
  const r = started(t, {});
  const dir = tmpDir('strand-git-');
  const key = Object.keys(r.env).find((k) => k.toUpperCase() === 'PATH')!;
  const win = process.platform === 'win32';
  const real = r.env[key]!.split(delimiter).map((d) => join(d, win ? 'git.exe' : 'git')).find((f) => existsSync(f))!;
  // It only says that it is old; the rest the real one does.
  writeFileSync(join(dir, 'git.mjs'), `import { spawnSync } from 'node:child_process';
const args = process.argv.slice(2);
if (args.at(-1) === 'version') console.log('git version 2.40.1');
else process.exitCode = spawnSync(${JSON.stringify(real)}, args, { stdio: 'inherit' }).status ?? 1;
`);
  writeFileSync(join(dir, win ? 'git.cmd' : 'git'), win ? `@"${process.execPath}" "${join(dir, 'git.mjs')}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${join(dir, 'git.mjs')}" "$@"\n`, { mode: 0o755 });
  const runs = new ReviewRuns({ root: r.root, node: process.execPath, env: { ...r.env, [key]: `${dir}${delimiter}${r.env[key]}` } });
  t.after(() => runs.close());
  await assert.rejects(runs.start(ID, 'standard'), /A review needs git 2\.41 or newer\. This is git version 2\.40\.1\./);
  assert.deepEqual(r.claude.calls(), []);
});

test('AT-8 two processes that start at once: exactly one runs, and no agent of the other starts', async (t) => {
  const r = started(t, { bugs: { sleepMs: 1500, answer: { findings: [] } } });
  const bugs = () => r.claude.calls().filter((c) => c.who === 'bugs').length;
  const none = () => runFiles(r.tracker).every((f) => f.run.state !== 'running');
  // One bead, from two apps.
  const second = new ReviewRuns({ root: r.root, node: process.execPath, env: r.env });
  // Another bead, of the same tracker.
  const third = new ReviewRuns({ root: rootFor({ ...r, bead: { ...r.bead, id: 'sub-b2' } }), node: process.execPath, env: r.env });
  t.after(() => Promise.all([second.close(), third.close()]));
  const both = await Promise.allSettled([r.runs.start(ID, 'standard'), second.start(ID, 'standard'), third.start('sub-b2', 'standard')]);
  assert.deepEqual(both.map((b) => b.status).sort(), ['fulfilled', 'rejected', 'rejected']);
  for (const b of both) if (b.status === 'rejected') assert.match(String(b.reason), /One runs at a time|runs already/);
  await until('it is done', none);
  assert.equal(bugs(), 1);
  // The command line, and the app.
  await until('the lock is free', () => !existsSync(join(r.tracker, '.strand', 'reviews', 'lock')));
  const cli = runCli(['review', 'start', ID, '--tier', 'standard'], r.ctx);
  const [code, app] = await Promise.all([cli, third.start('sub-b2', 'standard').then(() => 0, () => 1)]);
  assert.equal(code + app, 1);
  await until('it is done', none);
  assert.equal(bugs(), 2);
});
