import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { killTree } from '../src/host/kill.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('killTree refuses pid 1 and below and this process', async () => {
  const calls: string[] = [];
  const logs: string[] = [];
  for (const platform of ['linux', 'win32'] as const) {
    for (const pid of [0, 1, -5, process.pid]) {
      await killTree(pid, { platform, kill: (p) => void calls.push(`kill ${p}`), run: async () => (calls.push('run'), { code: 0, stdout: '', stderr: '' }), log: (l) => logs.push(l) });
    }
  }
  assert.deepEqual(calls, []);
  assert.equal(logs.length, 8);
});

test('killTree on linux and darwin kills the process group, else the pid alone', async () => {
  const calls: string[] = [];
  await killTree(1234, { platform: 'linux', kill: (p, s) => void calls.push(`${p} ${s}`) });
  assert.deepEqual(calls, ['-1234 SIGKILL']);
  calls.length = 0;
  const notLeader = (p: number, s: NodeJS.Signals) => {
    calls.push(`${p} ${s}`);
    if (p < 0) throw Object.assign(new Error('no such group'), { code: 'ESRCH' });
  };
  await killTree(1234, { platform: 'darwin', kill: notLeader });
  assert.deepEqual(calls, ['-1234 SIGKILL', '1234 SIGKILL']);
});

test('killTree on win32 runs taskkill /T /F, and with noWait starts it detached', async () => {
  const runs: string[][] = [];
  await killTree(1234, { platform: 'win32', run: async (cmd, args) => (runs.push([cmd, ...args]), { code: 0, stdout: '', stderr: '' }) });
  assert.deepEqual(runs, [['taskkill', '/PID', '1234', '/T', '/F']]);
  const spawned: { cmd: string; args: string[]; detached?: boolean; unref: boolean }[] = [];
  const spawn = ((cmd: string, args: string[], opts: { detached?: boolean }) => {
    const e = { cmd, args, detached: opts.detached, unref: false };
    spawned.push(e);
    return { on: () => {}, unref: () => (e.unref = true) };
  }) as unknown as typeof import('node:child_process').spawn;
  await killTree(1234, { platform: 'win32', noWait: true, spawn });
  assert.deepEqual(spawned, [{ cmd: 'taskkill', args: ['/PID', '1234', '/T', '/F'], detached: true, unref: true }]);
});

test('killTree kills a real process and the child it started', async (t) => {
  const dir = tmpDir('strand-kill-');
  const file = join(dir, 'child.pid');
  const code = [
    "const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    `require('node:fs').writeFileSync(${JSON.stringify(file)}, String(c.pid));`,
    'setInterval(() => {}, 1000);',
  ].join('\n');
  let pid = 0;
  const done = runWith(process.execPath, ['-e', code], { env: baseEnv(), detached: true, onSpawn: (p) => (pid = p) });
  await until(() => existsSync(file) && readFileSync(file, 'utf8') !== '');
  const child = Number(readFileSync(file, 'utf8'));
  t.after(() => {
    for (const p of [pid, child]) {
      try {
        process.kill(p, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });
  await killTree(pid);
  await done;
  await until(() => !alive(child), 5000);
});
