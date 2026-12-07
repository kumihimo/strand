import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { baseEnv } from './fixtures/env.ts';

const DIR = import.meta.dirname;

/** Each test file, by name, under test/ (subfolders included). */
function testFiles(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const name = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) out.push(...testFiles(join(dir, d.name), name));
    else if (d.name.endsWith('.test.ts')) out.push(name);
  }
  return out;
}

test('no test copies process.env except through baseEnv()', () => {
  // A spread, or the whole object handed on as an env. Reads and writes of one variable are fine.
  const copy = /\.\.\.\s*process\.env\b|\benv\s*:\s*process\.env\b(?!\.)/;
  const offenders = testFiles(DIR).filter((f) => copy.test(readFileSync(join(DIR, f), 'utf8')));
  assert.deepEqual(offenders, [], 'use baseEnv() from test/fixtures/env.ts');
});

test('no test passes an env to run(): it merges over process.env, so use runWith()', () => {
  // A call of run with an env option before the end of its statement. exec.test.ts tests run itself; this
  // file names it in its text.
  const call = /\brun\([^;]*?\benv\b/;
  const skip = ['exec.test.ts', 'env-guard.test.ts'];
  const offenders = testFiles(DIR).filter((f) => !skip.includes(f) && call.test(readFileSync(join(DIR, f), 'utf8')));
  assert.deepEqual(offenders, [], 'use runWith() from test/fixtures/env.ts');
});

test('every spawn or spawnSync of bd or of the strand CLI in a test passes an env', () => {
  // The whole statement, from the call to its end; a child with no env inherits the shell's BEADS_DIR.
  const call = /\bspawn(?:Sync)?\(\s*(?:'bd'|"bd"|process\.execPath\s*,\s*\[\s*STRAND\b)[^;]*/g;
  const offenders: string[] = [];
  for (const f of testFiles(DIR)) {
    if (f === 'env-guard.test.ts') continue;
    for (const m of readFileSync(join(DIR, f), 'utf8').matchAll(call)) {
      if (!/\benv\b/.test(m[0])) offenders.push(`${f}: ${m[0].split('\n')[0]}`);
    }
  }
  assert.deepEqual(offenders, [], 'pass env: { ...baseEnv(), ... } (and BEADS_DIR for bd)');
});

/** What a dev desktop app gives a session it starts: a test run in that session must not inherit them. */
const SESSION = ['STRAND_DEV', 'STRAND_HOST_PIPE', 'STRAND_HOST_ID', 'STRAND_SESSION_TOKEN', 'STRAND_SESSION_ID', 'STRAND_BEAD_ID', 'STRAND_SPEC_FORMAT'];

test('baseEnv drops STRAND_CONFIG_DIR, the session variables and every SDLC_* in any case and keeps the rest', () => {
  const keys = ['STRAND_CONFIG_DIR', 'SDLC_CONFIG_DIR', 'sdlc_workspace', 'STRAND_GUARD_PROBE', ...SESSION];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    process.env.STRAND_CONFIG_DIR = 'C:/demo/.config';
    process.env.SDLC_CONFIG_DIR = 'C:/demo/.config';
    process.env.sdlc_workspace = 'C:/real';
    process.env.STRAND_GUARD_PROBE = 'kept';
    for (const k of SESSION) process.env[k] = '1';
    const env = baseEnv();
    assert.equal(Object.keys(env).some((k) => ['STRAND_CONFIG_DIR', 'BEADS_DIR', 'BEADS_ACTOR', ...SESSION].includes(k.toUpperCase())), false);
    assert.equal(Object.keys(env).some((k) => k.toUpperCase().startsWith('SDLC_')), false);
    assert.equal(env.STRAND_GUARD_PROBE, 'kept');
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('every test process points GitButler at a throwaway data folder (npm test loads test/setup.ts)', () => {
  const dir = process.env.E2E_TEST_APP_DATA_DIR;
  assert.ok(dir, 'run the tests with npm test, or node --test --import ./test/setup.ts');
  assert.ok(dir.startsWith(tmpdir()), `${dir} is not a temp folder`);
  assert.equal(baseEnv().E2E_TEST_APP_DATA_DIR, dir, 'children must inherit it');
});

test('every test process gives bd and Dolt a throwaway home and config folder, with usage metrics off', () => {
  const env = baseEnv();
  for (const k of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'APPDATA', 'LOCALAPPDATA', 'DOLT_ROOT_PATH']) {
    const dir = process.env[k];
    assert.ok(dir, `${k} is not set: run the tests with npm test, or node --test --import ./test/setup.ts`);
    assert.ok(dir.startsWith(tmpdir()), `${k}=${dir} is not a temp folder`);
    assert.equal(env[k], dir, `children must inherit ${k}`);
  }
  assert.equal(env.BD_DISABLE_METRICS, '1');
});
