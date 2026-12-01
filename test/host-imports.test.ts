import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const hostDir = join(root, 'src', 'host');

/** The module specifiers a file imports or re-exports, dynamic imports with a string literal included. */
function specifiers(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const out: string[] = [];
  for (const m of text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)) out.push(m[1]!);
  return out;
}

test('the session host reaches no electron and no cockpit or electron folder code', () => {
  const start = readdirSync(hostDir).filter((f) => f.endsWith('.ts')).map((f) => join(hostDir, f));
  const seen = new Set<string>();
  const bad: string[] = [];
  const todo = [...start];
  while (todo.length > 0) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const spec of specifiers(file)) {
      const from = `${relative(root, file)} imports ${spec}`;
      if (spec === 'electron' || spec.startsWith('electron/')) bad.push(from);
      if (!spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      const rel = relative(root, target).split('\\').join('/');
      if (rel.startsWith('src/cockpit/') || rel.startsWith('electron/')) bad.push(from);
      else if (spec.endsWith('.ts') && existsSync(target)) todo.push(target);
    }
  }
  assert.deepEqual(bad, []);
  const reached = new Set([...seen].map((f) => relative(root, f).split('\\').join('/')));
  for (const f of ['src/host/main.ts', 'src/host/run.ts', 'src/host/launch.ts', 'src/host/client.ts']) assert.ok(reached.has(f), `walk did not reach ${f}`);
});
