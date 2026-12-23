import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contrast, hexToRgb, oklchToRgb, over, tokenBlock } from './fixtures/oklch.ts';
import { EPIC_COLOURS } from '../src/core/epic-colour.ts';
import { DONE_PART, OPEN_PART, STATE_STRIPS } from '../ui/src/lib/progress.ts';
import { LINES } from '../ui/src/lib/tree.ts';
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

/** What scrolls has one of these behind it; the terminal has its own. */
const UNDER_BARS = ['--background', '--card', '--popover', '--muted', '--sidebar'];
/** At rest a thumb is quiet: 1.7 to 1 shows it to who looks for it. In use it has the 3 of a control. High contrast has 7 always. */
for (const [theme, rest, use] of [['light', 1.7, 3], ['dark', 1.7, 3], ['contrast', 7, 7]] as const) {
  test(`AT-4 the thumb of a scroll bar in the ${theme} theme shows at rest, and more in use and under the pointer`, () => {
    const t = tokens(theme);
    const value = (token: string) => t[/^var\((--[\w-]+)\)$/.exec(t[token]!)?.[1] ?? token]!;
    const terminal = { ...tokenBlock(css, '.termhost'), ...(theme === 'light' ? {} : tokenBlock(css, `${BLOCKS[theme]} .termhost`)) }['--term-bg']!;
    const low: string[] = [];
    for (const [name, under] of [...UNDER_BARS.map((b) => [b, oklchToRgb(t[b]!)] as const), ['the terminal', hexToRgb(terminal)] as const]) {
      const [r, u, g] = ['--scroll-thumb', '--scroll-thumb-use', '--scroll-thumb-grab'].map((k) => contrast(over(oklchToRgb(value(k)), under), under)) as [number, number, number];
      // High contrast has the yellow of a focus for what is dragged.
      if (r < rest || Math.min(u, g) < use || r >= u || (theme !== 'contrast' && u >= g)) low.push(`on ${name}: ${[r, u, g].map((x) => x.toFixed(2)).join(', ')}`);
    }
    assert.deepEqual(low, []);
  });
}

for (const [theme, min] of [['light', 3], ['dark', 3], ['contrast', 7]] as const) {
  test(`AT-8 every line of the tree, a selected bead and one the filters do not match show in the ${theme} theme`, () => {
    const t = tokens(theme);
    const room = oklchToRgb(t['--background']!);
    const low: string[] = [];
    const check = (what: string, token: string, least: number) => {
      const ratio = contrast(oklchToRgb(t[token]!), room);
      if (ratio < least) low.push(`${what}: ${ratio.toFixed(2)}`);
    };
    for (const [kind, { colour }] of Object.entries(LINES)) check(kind, colour, min);
    check('focus', theme === 'contrast' ? '--ring' : '--foreground', min);
    check('selected', '--foreground', min);
    // Text: a pale bead, the notes, and the word on a line that closes a cycle.
    const text = theme === 'contrast' ? 7 : 4.5;
    check('pale text', '--muted-foreground', text);
    check('cycle', '--destructive', text);
    // A tag has its own background.
    if (contrast(oklchToRgb(t['--secondary-foreground']!), oklchToRgb(t['--secondary']!)) < text) low.push('tag');
    assert.deepEqual(low, []);
  });
}

for (const [theme, min] of [['light', 4.5], ['dark', 4.5], ['contrast', 7]] as const) {
  test(`AT-4 the title in an epic's pill in the ${theme} theme reaches ${min}:1 on every epic colour`, () => {
    const t = tokens(theme);
    const low: string[] = [];
    for (const [i, name] of EPIC_COLOURS.entries()) {
      const ratio = contrast(oklchToRgb(t['--epic-foreground']!), oklchToRgb(t[`--epic-${i + 1}`]!));
      if (ratio < min) low.push(`${name}: ${ratio.toFixed(2)}`);
    }
    assert.deepEqual(low, []);
  });

  test(`AT-2 the epic colours in the ${theme} theme are apart from each other`, () => {
    const t = tokens(theme);
    const lab = (v: string) => {
      const [L, C, H] = /oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/.exec(v)!.slice(1).map(Number) as [number, number, number];
      return [L, C * Math.cos((H * Math.PI) / 180), C * Math.sin((H * Math.PI) / 180)];
    };
    const all = EPIC_COLOURS.map((n, i): [string, number[]] => [n, lab(t[`--epic-${i + 1}`]!)]);
    const near: string[] = [];
    // About five times the smallest difference that can be seen side by side: a pill is small.
    for (const [i, [a, x]] of all.entries()) for (const [b, y] of all.slice(i + 1)) if (Math.hypot(...x.map((v, k) => v - y[k]!)) < 0.1) near.push(`${a} and ${b}`);
    assert.deepEqual(near, []);
  });

  test(`AT-4 the focus outline of a board card in the ${theme} theme reaches 3:1 on the board`, () => {
    // High contrast has its own, in --ring.
    const t = tokens(theme);
    assert.ok(contrast(oklchToRgb(t[theme === 'contrast' ? '--ring' : '--foreground']!), oklchToRgb(t['--muted']!)) >= 3);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`AT-4 every epic dot in the ${theme} theme reaches 3:1 on the surfaces it is on`, () => {
    const t = tokens(theme);
    const low: string[] = [];
    for (const [i, name] of EPIC_COLOURS.entries()) {
      for (const bg of ['--background', '--card', '--muted', '--secondary']) {
        const ratio = contrast(oklchToRgb(t[`--epic-${i + 1}`]!), oklchToRgb(t[bg]!));
        if (ratio < 3) low.push(`${name} on ${bg}: ${ratio.toFixed(2)}`);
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

test('AT-9 the line counts of a file keep a background their colours can be read on', () => {
  // A row of the tree turns grey under the pointer and as the current file, which is too close to the green and the red.
  const source = readFileSync(path.join(UI, 'components', 'DiffTab.tsx'), 'utf8');
  assert.match(source, /function LineCounts[\s\S]*?<span className="[^"]*\bbg-background\b[^"]*">\s*<span className="text-success">/);
  for (const [theme, min] of [['light', 4.5], ['dark', 4.5], ['contrast', 7]] as const) {
    const t = tokens(theme);
    for (const fg of ['--success', '--destructive']) assert.ok(contrast(oklchToRgb(t[fg]!), oklchToRgb(t['--background']!)) >= min, `${fg} in ${theme}`);
    for (const bg of ['--background', '--muted', '--secondary', '--card']) assert.ok(contrast(oklchToRgb(t['--muted-foreground']!), oklchToRgb(t[bg]!)) >= min, `a pill on ${bg} in ${theme}`);
  }
});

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
