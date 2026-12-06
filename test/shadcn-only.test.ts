import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UI = fileURLToPath(new URL('../ui/src/', import.meta.url));
const SHADCN = path.join(UI, 'components', 'ui');

/** Every .tsx file in ui/src outside components/ui (ADR 0026: controls come from shadcn/ui). */
function views(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return p === SHADCN ? [] : views(p);
    return e.name.endsWith('.tsx') ? [p] : [];
  });
}

/** Lines matching `re`, as `file:line: text`, skipping comment lines. */
function scan(re: RegExp): string[] {
  const found: string[] = [];
  for (const file of views(UI)) {
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (re.test(line)) found.push(`${path.relative(UI, file)}:${i + 1}: ${line.trim()}`);
    });
  }
  return found;
}

test('no raw table, checkbox, select, details, summary or button outside components/ui', () => {
  assert.deepEqual(scan(/<(table|select|details|summary|button)[\s>]|type=["']checkbox["']/), []);
});

test('no fixed pixel text sizes outside components/ui', () => {
  assert.deepEqual(scan(/\btext-\[[\d.]+px\]/), []);
});

/**
 * What layout.css may set: box, flex, grid, position, size, spacing, overflow and truncation, plus the desktop title
 * bar's drag region and its no-select, which go together. Colour, border, shadow, outline, type and the rest are
 * Tailwind classes in the markup, from the theme in index.css.
 */
const LAYOUT = new Set([
  'display', 'visibility', 'box-sizing', 'position', 'top', 'right', 'bottom', 'left', 'z-index',
  'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height', 'object-fit',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'flex', 'flex-direction', 'flex-wrap', 'align-items', 'align-content', 'justify-content', 'gap',
  'grid-column', 'grid-template-columns', 'grid-template-rows',
  'overflow', 'overflow-x', 'overflow-y', 'white-space', 'text-overflow', 'writing-mode', 'pointer-events',
  'app-region', '-webkit-app-region', 'user-select', '--header-height',
]);

test('layout.css sets layout properties only', () => {
  const css = readFileSync(path.join(UI, 'layout.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const found: string[] = [];
  for (const block of css.matchAll(/\{([^{}]*)\}/g)) {
    for (const decl of block[1]!.split(';')) {
      const prop = decl.split(':')[0]!.trim();
      if (prop && !LAYOUT.has(prop)) found.push(decl.trim());
    }
  }
  assert.deepEqual(found, []);
});
