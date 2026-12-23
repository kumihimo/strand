// The scroll bars of the cockpit (ADR 0055): one set of rules, which every scroller gets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8').replaceAll('\r\n', '\n');
const css = read('ui/src/index.css').replace(/\/\*[\s\S]*?\*\//g, '');

/** What a rule with exactly this selector sets, in index.css outside any layer. */
function rule(selector: string): string {
  const outside = css.slice(0, css.indexOf('@layer base'));
  const at = outside.indexOf(`\n${selector} {`);
  assert.ok(at >= 0, `index.css has a rule for ${selector}, outside the layers`);
  return outside.slice(outside.indexOf('{', at) + 1, outside.indexOf('}', at)).replace(/\s+/g, ' ').trim();
}

test('AT-2 no other place styles a scroll bar', () => {
  const STYLES = /scrollbar-(?:width|color|none|thin|auto|thumb|track)|scrollbar(?:Width|Color)|webkit-(?:scrollbar|resizer)|no-scrollbar|scrollbarSlider|overviewRuler/;
  // index.css has the rules. The diff's shadow root and the app's own two pages cannot see them, and are held to them below.
  const HELD = ['ui/src/index.css', 'ui/src/components/DiffCode.tsx', 'electron/handoff.ts'];
  const found = ['ui/src', 'electron', 'ui/index.html'].flatMap((top) =>
    (top.endsWith('.html') ? [top] : readdirSync(path.join(ROOT, top), { recursive: true, encoding: 'utf8' }).filter((f) => /\.(tsx?|css|cjs)$/.test(f)).map((f) => `${top}/${f.replaceAll(path.sep, '/')}`))
      // The copies of shadcn's components stay as the CLI writes them. The rules win over what they set.
      .filter((f) => !HELD.includes(f) && !f.startsWith('ui/src/components/ui/'))
      .flatMap((f) => read(f).split('\n').flatMap((line, i) => (STYLES.test(line) ? [`${f}:${i + 1}: ${line.trim()}`] : []))),
  );
  assert.deepEqual(found, []);
});

test('AT-1 the rules are for every scroller, so a new one cannot come with the bar of the system', () => {
  assert.equal(rule('*'), 'scrollbar-width: auto; scrollbar-color: auto;');
  assert.match(rule('::-webkit-scrollbar'), /display: block; width: var\(--scroll-bar\); height: var\(--scroll-bar\);/);
  // Two selectors that end in the pseudo-element alone: any element.
  assert.match(css, /\n::-webkit-scrollbar-thumb,\n/);
  assert.match(css, /\n::-webkit-scrollbar,\n::-webkit-scrollbar-corner \{\n\s+background: transparent;/);
});

test('AT-1 the bar in a diff and in the pages of the app is the same one', () => {
  const thumb = { size: 'min-width:32px', border: 'border:2px solid ', radius: 'border-radius:5px' };
  const own = `${css.slice(css.indexOf('\n::-webkit-scrollbar-thumb,'))}`.replace(/: /g, ':');
  for (const file of ['ui/src/components/DiffCode.tsx', 'electron/handoff.ts']) for (const part of Object.values(thumb)) assert.ok(read(file).includes(part) && own.includes(part), `${file}: ${part}`);
  const diff = read('ui/src/components/DiffCode.tsx');
  for (const name of ['--scroll-thumb', '--scroll-thumb-use', '--scroll-thumb-grab']) assert.ok(diff.includes(`var(${name})`), name);
  assert.match(rule('.diffcode'), /--diffs-scrollbar-gutter-override: var\(--scroll-bar\)/);
  assert.match(read('electron/handoff.ts'), new RegExp(`scrollbar\\{width:${/--scroll-bar: (\d+px)/.exec(css)![1]}`));
  assert.match(read('electron/licences.ts'), /<style>\$\{PAGE_SCROLL_BAR\}/);
});

test('AT-4 each theme tells the browser whether it is light or dark, and forced colours have the thumb', () => {
  assert.match(rule(':root'), /color-scheme: light;/);
  assert.match(rule('.dark'), /color-scheme: dark;/);
  const forced = css.slice(css.indexOf('@media (forced-colors: active) {\n    :root:root'));
  assert.match(forced, /--scroll-thumb: CanvasText;\s+--scroll-thumb-use: CanvasText;\s+--scroll-thumb-grab: Highlight;/);
  assert.match(forced, /forced-color-adjust: none/);
});
