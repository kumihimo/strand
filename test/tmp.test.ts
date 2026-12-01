import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { baseEnv } from './fixtures/env.ts';

const DIR = import.meta.dirname;
const FIXTURE = pathToFileURL(join(DIR, 'fixtures', 'tmp.ts')).href;

/** Run a script in a child Node that imports tmpDir, and return what it printed. */
function child(body: string): string {
  const code = `import { tmpDir } from ${JSON.stringify(FIXTURE)}; import { writeFileSync, mkdirSync } from 'node:fs'; ${body}`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: baseEnv(), encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test('tmpDir removes its folders, contents and all, when the process exits', () => {
  const out = child(`
    const a = tmpDir('strand-tmp-probe-'); mkdirSync(a + '/deep/er', { recursive: true }); writeFileSync(a + '/deep/er/f', 'x');
    const b = tmpDir('strand-tmp-probe-');
    console.log(JSON.stringify([a, b]));`);
  const dirs = JSON.parse(out) as string[];
  assert.equal(dirs.length, 2);
  assert.notEqual(dirs[0], dirs[1]);
  for (const d of dirs) assert.equal(existsSync(d), false, `${d} left behind`);
});

test('tmpDir cleans up after an uncaught error too', () => {
  const code = `import { tmpDir } from ${JSON.stringify(FIXTURE)}; console.log(tmpDir('strand-tmp-probe-')); throw new Error('boom');`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: baseEnv(), encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  assert.equal(existsSync(r.stdout.trim()), false);
});

test('no test makes a temp folder except through tmpDir()', () => {
  const files = readdirSync(DIR, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.test.ts'));
  const offenders = files.filter((f) => /\bmkdtemp(?:Sync)?\(/.test(readFileSync(join(DIR, f), 'utf8')));
  assert.deepEqual(offenders, [], 'use tmpDir() from test/fixtures/tmp.ts, which removes the folder on exit');
});
