import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import afterPack from '../scripts/after-pack.ts';
import { tmpDir } from './fixtures/tmp.ts';

const hooks = readFileSync(path.join(import.meta.dirname, '..', 'hooks', 'hooks.json'), 'utf8');

function packed(platform: 'linux' | 'win32', vendorFor: string, tools = ['node', 'bd', 'git']): string {
  const out = tmpDir('strand-afterpack-');
  const app = path.join(out, 'resources', 'app');
  const win = platform === 'win32';
  const exe: Record<string, string> = { node: win ? 'node/node.exe' : 'node/node', bd: win ? 'bd/bd.exe' : 'bd/bd', git: win ? 'git/cmd/git.exe' : 'git/bin/git' };
  for (const t of tools) {
    const f = path.join(app, 'vendor', exe[t]!);
    mkdirSync(path.dirname(f), { recursive: true });
    writeFileSync(f, '');
    writeFileSync(path.join(app, 'vendor', t, '.pin'), JSON.stringify({ platform: vendorFor }));
  }
  mkdirSync(path.join(app, 'hooks'), { recursive: true });
  writeFileSync(path.join(app, 'hooks', 'hooks.json'), hooks);
  return out;
}

test('AT-3 afterPack rewrites the packaged hooks.json to the bundled Node', async () => {
  for (const [platform, key, exe] of [['linux', 'linux-x64', 'node'], ['win32', 'win-x64', 'node.exe']] as const) {
    const out = packed(platform, key);
    try {
      await afterPack({ appOutDir: out, electronPlatformName: platform });
      const after = readFileSync(path.join(out, 'resources', 'app', 'hooks', 'hooks.json'), 'utf8');
      const cmds = [...after.matchAll(/"command": "((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`) as string);
      assert.ok(cmds.length >= 7);
      for (const c of cmds) assert.ok(c.startsWith(`"\${CLAUDE_PLUGIN_ROOT}/vendor/node/${exe}" "\${CLAUDE_PLUGIN_ROOT}/`), c);
      assert.ok(!cmds.some((c) => /^node /.test(c)));
      assert.ok(existsSync(path.join(out, 'resources', 'app', 'packaged')), 'the app is marked as packaged, so its host runs from a copy');
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }
});

test('AT-3 afterPack stops the build when a tool is missing or was fetched for another platform', async () => {
  const missing = packed('linux', 'linux-x64', ['node', 'bd']);
  const other = packed('win32', 'linux-x64');
  try {
    await assert.rejects(afterPack({ appOutDir: missing, electronPlatformName: 'linux' }), /git is not in the app.*fetch-vendor/);
    await assert.rejects(afterPack({ appOutDir: other, electronPlatformName: 'win32' }), /fetched for linux-x64, not win-x64/);
    await assert.rejects(afterPack({ appOutDir: other, electronPlatformName: 'darwin' }), /no bundled tools for darwin/);
  } finally {
    rmSync(missing, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});
