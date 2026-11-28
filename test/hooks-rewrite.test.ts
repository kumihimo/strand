import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { bundledNodeCommand, rewriteHooks } from '../scripts/hooks-rewrite.ts';

const checkout = readFileSync(path.join(import.meta.dirname, '..', 'hooks', 'hooks.json'), 'utf8');

type Hooks = { hooks: Record<string, { matcher?: string; hooks: { type: string; command: string; timeout: number }[] }[]> };
const commands = (h: Hooks) => Object.values(h.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((x) => x.command)));
/** The file with every command blanked: what must not change. */
const withoutCommands = (h: Hooks) =>
  JSON.stringify(h, (k, v) => (k === 'command' ? '' : v));

for (const [platform, exe] of [['linux', 'node'], ['win32', 'node.exe']] as const) {
  test(`AT-4 on ${platform} only the Node executable of each command changes, to vendor/node/${exe}`, () => {
    const out = rewriteHooks(checkout, platform);
    const before = JSON.parse(checkout) as Hooks;
    const after = JSON.parse(out) as Hooks;
    assert.equal(withoutCommands(after), withoutCommands(before));
    const b = commands(before);
    const a = commands(after);
    assert.ok(b.length >= 7);
    assert.equal(a.length, b.length);
    const node = `"\${CLAUDE_PLUGIN_ROOT}/vendor/node/${exe}"`;
    assert.equal(bundledNodeCommand(platform), node);
    for (let i = 0; i < b.length; i++) {
      assert.match(b[i]!, /^node "/);
      assert.equal(a[i], node + b[i]!.slice('node'.length));
    }
    // The text outside the command strings is byte for byte the same.
    assert.equal(out.replaceAll(JSON.stringify(node).slice(1, -1), 'node'), checkout);
  });

  test(`AT-4 on ${platform} a second rewrite changes nothing`, () => {
    const once = rewriteHooks(checkout, platform);
    assert.equal(rewriteHooks(once, platform), once);
  });
}

test('AT-4 a command that is neither bare nor bundled node is refused, so the build stops', () => {
  const odd = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'python x.py', timeout: 1 }] }] } });
  assert.throws(() => rewriteHooks(odd, 'linux'), /does not start with node/);
  assert.throws(() => rewriteHooks('{', 'linux'));
});
