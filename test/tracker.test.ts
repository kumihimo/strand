import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { CUSTOM_TYPES, initBeads, type BdRun } from '../src/core/tracker.ts';
import { tmpDir } from './fixtures/tmp.ts';

type Call = { args: string[]; cwd: string; env: Record<string, string> };

/** A bd that records its calls and makes `.beads` on init, as the real one does. */
function fakeBd(fail?: string): { bd: BdRun; calls: Call[] } {
  const calls: Call[] = [];
  const bd: BdRun = async (args, o) => {
    calls.push({ args, cwd: o.cwd, env: o.env });
    if (fail && args[0] === fail) return { code: 1, stdout: '', stderr: 'boom' };
    if (args[0] === 'init') mkdirSync(join(o.cwd, '.beads'));
    return { code: 0, stdout: '', stderr: '' };
  };
  return { bd, calls };
}

test('initBeads makes the folder, runs bd init and sets the custom types, with BEADS_DIR on the tracker', async () => {
  const root = tmpDir('strand-tracker-');
  try {
    const dir = join(root, 'strand', 'tracker');
    const { bd, calls } = fakeBd();
    assert.equal(await initBeads(dir, { bd }), true);
    assert.deepEqual(calls.map((c) => c.args), [['init', '--prefix', 'bd'], ['config', 'set', 'types.custom', CUSTOM_TYPES]]);
    for (const c of calls) {
      assert.equal(c.cwd, dir);
      assert.deepEqual(c.env, { BD_NON_INTERACTIVE: '1', BEADS_DIR: join(dir, '.beads') });
    }
    assert.match(readFileSync(join(dir, '.gitignore'), 'utf8'), /^artefacts\/\*\/scratch\/$/m);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('initBeads leaves a tracker with .beads alone apart from the custom types', async () => {
  const dir = tmpDir('strand-tracker-');
  try {
    mkdirSync(join(dir, '.beads'));
    const { bd, calls } = fakeBd();
    assert.equal(await initBeads(dir, { bd, prefix: 'sdlc' }), false);
    assert.deepEqual(calls.map((c) => c.args[0]), ['config']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('initBeads throws with bd\'s message when bd init fails', async () => {
  const dir = tmpDir('strand-tracker-');
  try {
    await assert.rejects(initBeads(dir, fakeBd('init')), /Beads could not make the tracker\. Boom\./);
    assert.equal(existsSync(join(dir, '.beads')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the custom types include milestone', () => {
  assert.ok(CUSTOM_TYPES.split(',').includes('milestone'));
});
