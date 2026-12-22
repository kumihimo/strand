import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contrast, oklchToRgb, over, tokenBlock } from './fixtures/oklch.ts';
import { DONE_PART, OPEN_PART, STATE_STRIPS } from '../ui/src/lib/progress.ts';
import engineer from './fixtures/engineer-theme.json' with { type: 'json' };

const UI = fileURLToPath(new URL('../ui/src/', import.meta.url));
const css = readFileSync(path.join(UI, 'index.css'), 'utf8');
const BLOCKS = { light: ':root', dark: '.dark', contrast: '.contrast' } as const;

/** The tokens a theme sees: High contrast is `.dark` with `.contrast` on top (src/core/theme.ts). */
function tokens(theme: keyof typeof BLOCKS): Record<string, string> {
  if (theme === 'light') return tokenBlock(css, ':root');
  if (theme === 'dark') return { ...tokenBlock(css, ':root'), ...tokenBlock(css, '.dark') };
  return { ...tokenBlock(css, ':root'), ...tokenBlock(css, '.dark'), ...tokenBlock(css, '.contrast') };
}

/** Text over surface: each pair the UI draws text with. */
const PAIRS: [string, string][] = [
  ['--foreground', '--background'],
  ['--card-foreground', '--card'],
  ['--popover-foreground', '--popover'],
  ['--primary-foreground', '--primary'],
  ['--secondary-foreground', '--secondary'],
  ['--muted-foreground', '--background'],
  ['--muted-foreground', '--card'],
  ['--muted-foreground', '--muted'],
  ['--accent-foreground', '--accent'],
  ['--destructive', '--background'],
  ['--destructive', '--card'],
  ['--background', '--destructive'],
  ['--sidebar-foreground', '--sidebar'],
  ['--sidebar-accent-foreground', '--sidebar-accent'],
  ...(['warning', 'success', 'info'] as const).flatMap((s): [string, string][] => [
    [`--${s}`, '--background'],
    [`--${s}`, '--card'],
    [`--${s}-foreground`, `--${s}`],
  ]),
];

for (const [theme, min] of [['light', 4.5], ['dark', 4.5], ['contrast', 7]] as const) {
  test(`AT-5 every text pair in the ${theme} theme reaches ${min}:1`, () => {
    const t = tokens(theme);
    const low: string[] = [];
    for (const [fg, bg] of PAIRS) {
      assert.ok(t[fg] && t[bg], `${theme} defines ${fg} and ${bg}`);
      const surface = oklchToRgb(t[bg]);
      const ratio = contrast(over(oklchToRgb(t[fg]), surface), surface);
      if (ratio < min) low.push(`${fg} on ${bg}: ${ratio.toFixed(2)}`);
    }
    assert.deepEqual(low, []);
  });
}

/** Not text, so WCAG asks 3:1 of light and dark; High contrast keeps its 7:1. */
for (const [theme, min] of [['light', 3], ['dark', 3], ['contrast', 7]] as const) {
  test(`AT-5 every colour of a progress bar in the ${theme} theme reaches ${min}:1 on the track and on the card`, () => {
    const t = tokens(theme);
    const low: string[] = [];
    for (const [part, classes] of Object.entries({ done: DONE_PART, open: OPEN_PART, ...STATE_STRIPS })) {
      const fill = /(?:^| )(?:bg|ring)-([a-z]+(?:-[a-z]+)*)$/.exec(classes)?.[1];
      assert.ok(fill && t[`--${fill}`], `${part} ends with a theme colour at full strength: ${classes}`);
      for (const under of ['--muted', '--card']) {
        const ratio = contrast(oklchToRgb(t[`--${fill}`]!), oklchToRgb(t[under]!));
        if (ratio < min) low.push(`${part}, --${fill} on ${under}: ${ratio.toFixed(2)}`);
      }
    }
    assert.deepEqual(low, []);
  });
}

/** The diff's variables in a theme (`.diffcode`), with `var(--token)` read from the theme. */
function diffTokens(theme: keyof typeof BLOCKS): Record<string, string> {
  const block = (sel: string) => tokenBlock(css, sel);
  const d = { ...block('.diffcode'), ...(theme === 'light' ? {} : block('.dark .diffcode')), ...(theme === 'contrast' ? block('.contrast .diffcode') : {}) };
  const t = tokens(theme);
  return Object.fromEntries(Object.entries(d).map(([k, v]) => [k, /^var\((--[\w-]+)\)$/.exec(v)?.[1] ? t[/^var\((--[\w-]+)\)$/.exec(v)![1]!]! : v]));
}

for (const [theme, min] of [['light', 4.5], ['dark', 4.5], ['contrast', 7]] as const) {
  test(`every colour of diff text in the ${theme} theme reaches ${min}:1 on every line colour`, () => {
    const d = diffTokens(theme);
    const text = Object.keys(d).filter((k) => /^--diffs-(token-|foreground$|fg-number)/.test(k));
    const under = Object.keys(d).filter((k) => /^--diffs-(background$|bg-(addition|deletion|context)-)|^--diff-(added|removed)$/.test(k));
    assert.ok(text.length > 12 && under.length >= 7, `${text.length} text colours on ${under.length}`);
    const low: string[] = [];
    for (const fg of text) {
      for (const bg of under) {
        // Line numbers never sit on a word's highlight.
        if (fg.includes('number') && bg.includes('emphasis')) continue;
        const ratio = contrast(oklchToRgb(d[fg]!), oklchToRgb(d[bg]!));
        if (ratio < min) low.push(`${fg} on ${bg}: ${ratio.toFixed(2)}`);
      }
    }
    // The + and - signs sit on their own line's colour only.
    for (const [fg, bg] of [['--diffs-addition-color-override', '--diff-added'], ['--diffs-deletion-color-override', '--diff-removed']] as const) {
      const ratio = contrast(oklchToRgb(d[fg]!), oklchToRgb(d[bg]!));
      if (ratio < min) low.push(`${fg} on ${bg}: ${ratio.toFixed(2)}`);
    }
    assert.deepEqual(low, []);
  });
}

test('AT-5 High contrast has white text on black and full-strength borders', () => {
  const t = tokens('contrast');
  assert.equal(t['--background'], 'oklch(0 0 0)');
  assert.equal(t['--foreground'], 'oklch(1 0 0)');
  const black = oklchToRgb('oklch(0 0 0)');
  for (const k of ['--border', '--input', '--ring']) assert.ok(contrast(oklchToRgb(t[k]), black) >= 7, `${k} stands out on black`);
});

test('AT-12 the light and dark tokens equal the engineer theme, except the darkened light --muted-foreground', () => {
  const expected = { ':root': { ...engineer[':root'], '--muted-foreground': 'oklch(0.53 0.031 107.3)' }, '.dark': engineer['.dark'] };
  for (const sel of [':root', '.dark'] as const) {
    const block = tokenBlock(css, sel);
    for (const [k, v] of Object.entries(expected[sel])) assert.equal(block[k], v, `${sel} ${k}`);
  }
});

const PALETTE = /\b(?:bg|text|border(?:-[xytrblse])?|ring|shadow|fill|stroke|outline|from|via|to|divide|decoration|accent|caret)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|white|black)\b/;
const COLOUR = /#[0-9a-fA-F]{3,8}\b(?![-/\w])|\b(?:rgba?|hsla?|oklch)\(/;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return p === path.join(UI, 'components', 'ui') ? [] : sources(p);
    return /\.(tsx?|css)$/.test(e.name) && e.name !== 'index.css' ? [p] : [];
  });
}

test('AT-6 no view or component outside components/ui names a palette or literal colour', () => {
  const found: string[] = [];
  for (const file of sources(UI)) {
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (PALETTE.test(line) || COLOUR.test(line)) found.push(`${path.relative(UI, file)}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(found, []);
});

test('Badge variants take their colours from theme tokens, not the stock palette', () => {
  const badge = readFileSync(path.join(UI, 'components', 'ui', 'badge.tsx'), 'utf8');
  const found = badge.split('\n').filter((line) => PALETTE.test(line) || COLOUR.test(line));
  assert.deepEqual(found, []);
});

test('AT-6 the status tokens are defined in every theme and mapped for Tailwind', () => {
  for (const s of ['warning', 'success', 'info']) {
    for (const sel of Object.values(BLOCKS)) {
      const b = tokenBlock(css, sel);
      assert.ok(b[`--${s}`] && b[`--${s}-foreground`], `${sel} defines --${s} and --${s}-foreground`);
    }
    assert.match(css, new RegExp(`--color-${s}: var\\(--${s}\\);`));
    assert.match(css, new RegExp(`--color-${s}-foreground: var\\(--${s}-foreground\\);`));
  }
});
