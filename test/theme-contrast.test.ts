import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contrast, oklchToRgb, over, tint, toHex, tokenBlock, type Rgb } from './fixtures/oklch.ts';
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
    check('focus, and the ring of a selected pale bead', theme === 'contrast' ? '--ring' : '--foreground', min);
    // The ring of a filled one is in the colour the fill gives it.
    const ring = contrast(oklchToRgb(fillTokens(theme)['--primary']!), room);
    if (ring < min) low.push(`selected: ${ring.toFixed(2)}`);
    // Text: a pale bead, the notes, and the word on a line that closes a cycle.
    const text = theme === 'contrast' ? 7 : 4.5;
    check('pale text', '--muted-foreground', text);
    check('cycle', '--destructive', text);
    // A tag has its own background.
    if (contrast(oklchToRgb(t['--secondary-foreground']!), oklchToRgb(t['--secondary']!)) < text) low.push('tag');
    assert.deepEqual(low, []);
  });
}

/** The tokens inside a filled board card (`.epicfill`): the theme's, with those that change on a fill. */
function fillTokens(theme: keyof typeof BLOCKS): Record<string, string> {
  return { ...tokens(theme), ...tokenBlock(css, '.epicfill'), ...(theme === 'light' ? {} : tokenBlock(css, '.dark .epicfill')), ...(theme === 'contrast' ? tokenBlock(css, '.contrast .epicfill') : {}) };
}
const fills = (t: Record<string, string>) => EPIC_COLOURS.map((name, i) => ({ name, rgb: oklchToRgb(t[`--epic-${i + 1}-fill`]!) }));
/** The text of a pill on a fill: its token, and how much of that token its own background has (ui/badge.tsx). */
const PILLS: Record<string, { token: string; tint: number }> = {
  muted: { token: '--muted-foreground', tint: 0 },
  warning: { token: '--warning', tint: 0.1 },
  success: { token: '--success', tint: 0.1 },
  info: { token: '--info', tint: 0.1 },
};

for (const [theme, min] of [['light', 4.5], ['dark', 4.5], ['contrast', 7]] as const) {
  test(`AT-4 all text and every pill of a board card in the ${theme} theme reaches ${min}:1 on every epic colour`, () => {
    const t = fillTokens(theme);
    const pills = { ...PILLS, title: { token: '--card-foreground', tint: 0 }, id: { token: '--muted-foreground', tint: 0 }, destructive: { token: '--on-fill-destructive', tint: theme === 'light' ? 0.1 : 0.2 } };
    const low: string[] = [];
    for (const { name, rgb } of fills(t)) {
      for (const [what, { token, tint: amount }] of Object.entries(pills)) {
        const ratio = contrast(oklchToRgb(t[token]!), tint(t[token]!, amount, rgb));
        if (ratio < min) low.push(`${what} on ${name}: ${ratio.toFixed(2)}`);
      }
    }
    // These two have a solid background of their own: P0, and the epic's title.
    for (const [what, fg, bg] of [['P0', '--background', '--destructive'], ['epic title', '--secondary-foreground', '--secondary']] as const) {
      const ratio = contrast(oklchToRgb(t[fg]!), oklchToRgb(t[bg]!));
      if (ratio < min) low.push(`${what}: ${ratio.toFixed(2)}`);
    }
    assert.deepEqual(low, []);
  });

  test(`AT-4 what is not text on a board card in the ${theme} theme reaches 3:1: lights, selection and focus`, () => {
    const t = fillTokens(theme);
    const [board, plain] = [oklchToRgb(t['--muted']!), tokens(theme)];
    const low: string[] = [];
    const check = (what: string, a: Rgb, b: Rgb, min = 3) => contrast(a, b) < min && low.push(`${what}: ${contrast(a, b).toFixed(2)}`);
    // The focus outline is off the card, on the board. High contrast has its own, in --ring.
    check('focus on the board', oklchToRgb(plain[theme === 'contrast' ? '--ring' : '--foreground']!), board);
    check('selection on the board', oklchToRgb(t['--primary']!), board);
    for (const { name, rgb } of fills(t)) {
      for (const token of ['--success', '--warning', '--info', '--primary']) check(`${token} on ${name}`, oklchToRgb(t[token]!), rgb);
    }
    assert.deepEqual(low, []);
  });

  test(`AT-3 every epic fill in the ${theme} theme is apart from the plain card and from each other`, () => {
    const t = tokens(theme);
    const lab = (v: string) => {
      const [L, C, H] = /oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)/.exec(v)!.slice(1).map(Number) as [number, number, number];
      return [L, C * Math.cos((H * Math.PI) / 180), C * Math.sin((H * Math.PI) / 180)];
    };
    const all: [string, number[]][] = [['plain', lab(t['--card']!)], ...EPIC_COLOURS.map((n, i): [string, number[]] => [n, lab(t[`--epic-${i + 1}-fill`]!)])];
    const near: string[] = [];
    // About three times the smallest difference that can be seen side by side.
    for (const [i, [a, x]] of all.entries()) for (const [b, y] of all.slice(i + 1)) if (Math.hypot(...x.map((v, k) => v - y[k]!)) < 0.06) near.push(`${a} and ${b}`);
    assert.deepEqual(near, []);
  });
}

test('AT-4 a tint is worked out as the browser paints it, colours outside sRGB too', () => {
  // Read from the pixels of a page in the app's Electron.
  for (const [bg, value, amount, want] of [
    ['oklch(0.275 0.056 95)', 'oklch(0.955 0.032 20)', 0.2, '#5b4e2e'],
    ['oklch(0.93 0.111 95)', 'oklch(0.42 0.17 27)', 0.1, '#f4d082'],
    ['oklch(0.36 0.074 95)', 'oklch(0.89 0.062 20)', 0.2, '#6e5928'],
  ] as const) {
    const [got, exact] = [toHex(tint(value, amount, oklchToRgb(bg))), want].map((h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)));
    assert.ok(got!.every((c, i) => Math.abs(c - exact![i]!) <= 1), `${value} on ${bg}: ${got}, painted ${exact}`);
  }
});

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

test('AT-4 the pills of a card take the tints this file checks', () => {
  const badge = readFileSync(path.join(UI, 'components', 'ui', 'badge.tsx'), 'utf8');
  for (const [name, { token, tint }] of Object.entries(PILLS)) {
    const classes = new RegExp(`\\b${name}: "([^"]+)"`).exec(badge)![1]!.split(' ');
    assert.ok(classes.includes(`text-${token.slice(2)}`), name);
    assert.deepEqual(classes.filter((c) => c.startsWith('bg-')), tint ? [`bg-${name}/${tint * 100}`] : [], name);
  }
  assert.match(badge, /"destructive-solid": "bg-destructive text-background"/);
  assert.match(badge, /secondary:\s*"bg-secondary text-secondary-foreground /);
  assert.match(badge, /"bg-destructive\/10 text-destructive [^"]*dark:bg-destructive\/20/);
  assert.match(css, /\.epicfill \[data-variant="destructive"\] \{\s*--destructive: var\(--on-fill-destructive\);/);
});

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
