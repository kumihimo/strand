// Text on a terminal: what may be shown, how wide it is, how it is cut and wrapped. Pure.

/**
 * Characters that act on the terminal or on the text around them: C0 and C1 controls (every escape sequence starts
 * with one), bidi overrides and isolates, line separators, invisible tag characters, lone surrogates. Each shows as
 * U+FFFD, so nothing in a spec is hidden from the engineer who approves it.
 */
const UNSAFE = /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069\u2028\u2029\u206a-\u206f\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;
/** Invisible and harmless: direction marks, zero-width space, word joiner, soft hyphen, byte order mark. */
const INVISIBLE = /[\u200b\u200e\u200f\u061c\u2060-\u2064\u00ad\ufeff]/g;
const PLAIN = /^[\x20-\x7e]*$/;
/** Text of one-cell characters that never join: ASCII, accented Latin, and the usual dashes, quotes and ellipsis. */
const NARROW = /^[\x20-\x7e\xa1-\xac\xae-\u02ff\u2010-\u2027]*$/;

/** Colour and cursor sequences, as in pasted tool output. They hold no text a reader could miss, so they go whole. */
const CSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

/** Bead text made safe to show, keeping its line breaks. */
export function cleanText(s: string): string {
  if (PLAIN.test(s)) return s;
  return s
    .replace(CSI, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/\t/g, '  ').replace(INVISIBLE, '').replace(UNSAFE, '\ufffd'))
    .join('\n');
}

/** One line of bead text, safe to show. */
export const cleanLine = (s: string): string => cleanText(s).replace(/\n/g, ' ');

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
/** What a reader sees as single characters: `e` with an accent, a flag, a family emoji. */
export const graphemes = (s: string): string[] => (NARROW.test(s) ? [...s] : Array.from(segmenter.segment(s), (x) => x.segment));

/** East Asian wide and fullwidth blocks. */
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\ua960-\ua97f\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{17000}-\u{18cff}\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]/u;
const EMOJI = /\p{Emoji_Presentation}|\ufe0f/u;
const NO_WIDTH = /^[\p{M}\p{Cf}]+$/u;

/** Cells of one grapheme: 0, 1 or 2. */
function cells(g: string): number {
  if (g.length === 1 && g >= ' ' && g <= '~') return 1;
  if (EMOJI.test(g) || WIDE.test(g)) return 2;
  return NO_WIDTH.test(g) ? 0 : 1;
}

/** Cells the text takes. */
export function width(s: string): number {
  if (NARROW.test(s)) return s.length;
  let n = 0;
  for (const g of graphemes(s)) n += cells(g);
  return n;
}

/** The start of `s` that fits in `max` cells; never half a character. */
function take(s: string, max: number): string {
  if (NARROW.test(s)) return s.slice(0, Math.max(0, max));
  let out = '';
  let n = 0;
  for (const g of graphemes(s)) {
    n += cells(g);
    if (n > max) break;
    out += g;
  }
  return out;
}

/** `s` in at most `max` cells, ending in an ellipsis when it was cut. */
export function truncate(s: string, max: number): string {
  if (width(s) <= max) return s;
  return max < 1 ? '' : `${take(s, max - 1)}…`;
}

/** `s` cut or filled with spaces to exactly `n` cells. */
export function pad(s: string, n: number): string {
  const t = truncate(s, n);
  return t + ' '.repeat(Math.max(0, n - width(t)));
}

/**
 * Bead text as lines of at most `max` cells: broken between words, the indent kept on the lines that follow, a word
 * longer than a line broken where it must be.
 */
export function wrap(text: string, max: number): readonly string[] {
  if (text.length < CACHE_FROM) return wrapNow(text, max);
  const had = wrapped.get(text);
  if (had?.max === max) return had.lines;
  const lines = wrapNow(text, max);
  if (wrapped.size >= CACHE_MAX) wrapped.clear();
  wrapped.set(text, { max, lines });
  return lines;
}

/** Long texts as last wrapped: a spec is laid out several times for each key, and seldom changes. */
const wrapped = new Map<string, { max: number; lines: readonly string[] }>();
const CACHE_FROM = 200;
const CACHE_MAX = 100;

function wrapNow(text: string, max: number): string[] {
  const out: string[] = [];
  for (const line of cleanText(text).split('\n')) {
    if (width(line) <= max) {
      out.push(line.trimEnd());
      continue;
    }
    const lead = /^\s*(?:[-*] (?:\[[ xX]\] )?|\d+\. )?/.exec(line)![0];
    const indent = lead.length < max / 2 ? ' '.repeat(lead.length) : '';
    let cur = '';
    let n = 0;
    const flush = () => {
      out.push(cur.trimEnd());
      cur = indent;
      n = indent.length;
    };
    for (const word of line.match(/\s+|\S+/g) ?? []) {
      const w = width(word);
      if (n + w > max && /^\s/.test(word)) {
        flush();
        continue;
      }
      if (n + w > max && cur.trim() !== '') flush();
      if (n + w <= max) {
        cur += word;
        n += w;
        continue;
      }
      for (const g of graphemes(word)) {
        const c = cells(g);
        // At least one character per line, however narrow.
        if (n + c > max && cur.trim() !== '') flush();
        cur += g;
        n += c;
      }
    }
    if (cur.trim() !== '') out.push(cur.trimEnd());
  }
  return out;
}

/* ---------- styled lines ---------- */

export type Style = 'bold' | 'dim' | 'mark' | 'head' | 'good' | 'warn' | 'bad' | 'accent';
/** A line is spans of text, each with at most one style. */
export type Span = string | readonly [string, Style];
export type Line = readonly Span[];

export type Look = { color: boolean; unicode: boolean };

const SGR: Record<Style, { color: string; plain: string }> = {
  bold: { color: '1', plain: '1' },
  dim: { color: '2', plain: '2' },
  mark: { color: '7', plain: '7' },
  head: { color: '1;36', plain: '1' },
  good: { color: '32', plain: '' },
  warn: { color: '33', plain: '1' },
  bad: { color: '31', plain: '1' },
  accent: { color: '36', plain: '' },
};

/** The marks the views use, for a terminal without UTF-8. Each is one cell, so the layout holds. */
const ASCII: Record<string, string> = { '…': '~', '·': '-', '─': '-', '█': '#', '░': '.', '●': '*', '\ufffd': '?', '\u2018': "'", '\u2019': "'", '\u201c': '"', '\u201d': '"', '\u2013': '-', '\u2014': '-' };

const toAscii = (s: string): string => (PLAIN.test(s) ? s : graphemes(s).map((g) => (PLAIN.test(g) ? g : (ASCII[g] ?? '?'.repeat(cells(g))))).join(''));

export const lineText = (l: Line): string => l.map((s) => (typeof s === 'string' ? s : s[0])).join('');

/**
 * A line as it goes to the terminal, cut to `cols` cells. Every span is cleaned here, whatever built it: this is the
 * one way text reaches the screen, so no bead can send it an escape sequence.
 */
export function toAnsi(line: Line, cols: number, look: Look): string {
  let out = '';
  let left = cols;
  for (const span of line) {
    if (left <= 0) break;
    const [raw, style] = typeof span === 'string' ? [span, undefined] : span;
    const cut = truncate(cleanLine(raw), left);
    left -= width(cut);
    const text = look.unicode ? cut : toAscii(cut);
    const code = style && SGR[style][look.color ? 'color' : 'plain'];
    out += code && text ? `\x1b[${code}m${text}\x1b[0m` : text;
  }
  return out;
}

/** A selected line: one inverse bar over the whole width, whatever styles its spans have. */
export const marked = (line: Line, cols: number): Line => [[pad(cleanLine(lineText(line)), cols), 'mark']];
