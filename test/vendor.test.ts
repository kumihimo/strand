import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { BD_ENV, bundledSessionPath, resolveTool, toolEnv, vendorPlatform, type Vendored } from '../src/core/vendor.ts';
import { tmpDir } from './fixtures/tmp.ts';

function root(files: string[]): string {
  const dir = tmpDir('strand-vendor-');
  for (const f of files) {
    mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    writeFileSync(path.join(dir, f), '');
    chmodSync(path.join(dir, f), 0o755);
  }
  return dir;
}

test('AT-5 without vendor/ each tool resolves to its bare name and no env', () => {
  const r = root([]);
  try {
    for (const name of ['node', 'bd', 'git'] as Vendored[]) {
      assert.deepEqual(resolveTool(name, { root: r, platform: 'linux', env: {} }), { cmd: name, env: {}, bundled: false });
      assert.deepEqual(resolveTool(name, { root: r, platform: 'win32', env: {} }), { cmd: name, env: {}, bundled: false });
    }
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('AT-5 on Linux node, bd and git resolve to vendor/, git with dugite-native env', () => {
  const r = root(['vendor/node/node', 'vendor/bd/bd', 'vendor/git/bin/git']);
  try {
    const v = path.join(r, 'vendor');
    assert.deepEqual(resolveTool('node', { root: r, platform: 'linux', env: {} }), { cmd: path.join(v, 'node', 'node'), env: {}, bundled: true });
    assert.deepEqual(resolveTool('bd', { root: r, platform: 'linux', env: {} }), { cmd: path.join(v, 'bd', 'bd'), env: {}, bundled: true });
    const g = resolveTool('git', { root: r, platform: 'linux', env: {} });
    const dir = path.join(v, 'git');
    assert.equal(g.cmd, path.join(dir, 'bin', 'git'));
    assert.equal(g.bundled, true);
    assert.deepEqual(g.env, {
      GIT_EXEC_PATH: path.join(dir, 'libexec', 'git-core'),
      GIT_CONFIG_SYSTEM: path.join(dir, 'etc', 'gitconfig'),
      GIT_TEMPLATE_DIR: path.join(dir, 'share', 'git-core', 'templates'),
      PREFIX: dir,
      GIT_SSL_CAINFO: path.join(dir, 'ssl', 'cacert.pem'),
    });
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('AT-5 the user keeps their own CA bundle and system gitconfig', () => {
  const r = root(['vendor/git/bin/git']);
  try {
    const g = resolveTool('git', { root: r, platform: 'linux', env: { GIT_SSL_CAINFO: '/my/ca.pem', GIT_CONFIG_SYSTEM: '/my/gitconfig' } });
    assert.equal(g.env.GIT_SSL_CAINFO, undefined);
    assert.equal(g.env.GIT_CONFIG_SYSTEM, undefined);
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('AT-5 on Windows git is cmd/git.exe with ucrt64 on the front of PATH, under the env key in use', () => {
  const r = root(['vendor/node/node.exe', 'vendor/bd/bd.exe', 'vendor/git/cmd/git.exe']);
  try {
    const v = path.join(r, 'vendor');
    assert.equal(resolveTool('node', { root: r, platform: 'win32', env: {} }).cmd, path.join(v, 'node', 'node.exe'));
    assert.equal(resolveTool('bd', { root: r, platform: 'win32', env: {} }).cmd, path.join(v, 'bd', 'bd.exe'));
    const g = resolveTool('git', { root: r, platform: 'win32', env: { Path: 'C:\\Windows' } });
    const dir = path.join(v, 'git');
    assert.equal(g.cmd, path.join(dir, 'cmd', 'git.exe'));
    assert.deepEqual(g.env, {
      GIT_EXEC_PATH: path.join(dir, 'ucrt64', 'libexec', 'git-core'),
      Path: [path.join(dir, 'ucrt64', 'bin'), path.join(dir, 'ucrt64', 'usr', 'bin'), 'C:\\Windows'].join(';'),
    });
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('AT-5 a vendor folder for one tool does not bundle the others', () => {
  const r = root(['vendor/bd/bd']);
  try {
    assert.equal(resolveTool('bd', { root: r, platform: 'linux', env: {} }).bundled, true);
    assert.equal(resolveTool('git', { root: r, platform: 'linux', env: {} }).cmd, 'git');
    assert.equal(resolveTool('node', { root: r, platform: 'linux', env: {} }).cmd, 'node');
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('bundledSessionPath puts the bundled Node and bd folders at the front of PATH, only those bundled', () => {
  const both = root(['vendor/node/node', 'vendor/bd/bd', 'vendor/git/bin/git']);
  const bdOnly = root(['vendor/bd/bd']);
  const none = root([]);
  try {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin', HOME: '/h' };
    assert.deepEqual(bundledSessionPath(env, { root: both, platform: 'linux' }), {
      PATH: `${path.join(both, 'vendor', 'node')}:${path.join(both, 'vendor', 'bd')}:/usr/bin`,
    });
    assert.deepEqual(bundledSessionPath(env, { root: bdOnly, platform: 'linux' }), { PATH: `${path.join(bdOnly, 'vendor', 'bd')}:/usr/bin` });
    assert.deepEqual(bundledSessionPath(env, { root: none, platform: 'linux' }), {});
    assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/h' }, 'the input env is not changed');
  } finally {
    for (const r of [both, bdOnly, none]) rmSync(r, { recursive: true, force: true });
  }
});

test('bundledSessionPath on Windows keeps the PATH key in use and joins with ;', () => {
  const r = root(['vendor/node/node.exe']);
  try {
    assert.deepEqual(bundledSessionPath({ Path: 'C:\\Windows' }, { root: r, platform: 'win32' }), { Path: `${path.join(r, 'vendor', 'node')};C:\\Windows` });
    assert.deepEqual(bundledSessionPath({}, { root: r, platform: 'win32' }), { Path: path.join(r, 'vendor', 'node') });
  } finally {
    rmSync(r, { recursive: true, force: true });
  }
});

test('bd runs with its usage metrics off, and the other tools get nothing extra', () => {
  assert.deepEqual(BD_ENV, { BD_DISABLE_METRICS: '1' });
  assert.deepEqual(toolEnv('bd'), { BD_DISABLE_METRICS: '1' });
  assert.deepEqual(toolEnv('git'), {});
  assert.deepEqual(toolEnv('node'), {});
});

test('vendorPlatform names the manifest platform, and refuses one Strand does not bundle', () => {
  assert.equal(vendorPlatform('linux', 'x64'), 'linux-x64');
  assert.equal(vendorPlatform('win32', 'x64'), 'win-x64');
  assert.throws(() => vendorPlatform('darwin', 'arm64'), /no bundled tools for darwin-arm64/);
});

test('bundledSessionPath adds the bundled git for a worktree session only when PATH has none', () => {
  const r = root(['vendor/git/bin/git']);
  const bundled = path.join(r, 'vendor', 'git', 'bin');
  // Made-up folders: a real one has a drive letter on Windows, whose colon splits a Linux PATH.
  const has = (git: string) => (f: string) => f === git || existsSync(f);
  assert.deepEqual(bundledSessionPath({ PATH: '/sbin:/own' }, { root: r, platform: 'linux', exists: has(path.join('/own', 'git')) }, true), {});
  const win = root(['vendor/git/cmd/git.exe']);
  const onWin = { root: win, platform: 'win32', exists: has(path.join('C:\\Own Git\\cmd', 'git.exe')) } as const;
  assert.deepEqual(bundledSessionPath({ Path: 'C:\\Windows;C:\\Own Git\\cmd' }, onWin, true), {});
  assert.deepEqual(bundledSessionPath({ PATH: '/nothing' }, { root: r, platform: 'linux' }), {});
  const got = bundledSessionPath({ PATH: '/nothing' }, { root: r, platform: 'linux' }, true);
  assert.equal(got.PATH, `/nothing:${bundled}`);
  assert.equal(got.GIT_EXEC_PATH, path.join(r, 'vendor', 'git', 'libexec', 'git-core'));
  const w = bundledSessionPath({ Path: 'C:\\Windows' }, { root: win, platform: 'win32' }, true);
  assert.match(w.Path!, /ucrt64.*;C:\\Windows;.*cmd$/);
});
