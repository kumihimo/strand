// Text entry: a text, a cursor in it, and what each key does to them. Pure.
import { isChar, type Key } from './keys.ts';
import { cleanText, graphemes, width } from './text.ts';

/** `pos` is an index into `text`, always between two graphemes. */
export type Edit = { text: string; pos: number };

export const editOf = (text = ''): Edit => ({ text, pos: text.length });

/**
 * The text as the lines it takes on screen, broken by character at `cols` cells, as ranges of `text`. The cursor may
 * sit after the last character of a line, so a full line leaves one cell for it.
 */
export function editLines(text: string, cols: number): readonly TextRange[] {
  if (last?.text !== text || last.cols !== cols) last = { text, cols, lines: layOut(text, cols) };
  return last.lines;
}

type TextRange = { start: number; end: number };
/** The layout of the text being typed: each key asks for it several times. */
let last: { text: string; cols: number; lines: readonly TextRange[] } | undefined;

function layOut(text: string, cols: number): TextRange[] {
  const max = Math.max(1, cols - 1);
  const out: TextRange[] = [];
  let start = 0;
  for (const line of text.split('\n')) {
    let at = start;
    let from = start;
    let n = 0;
    for (const g of graphemes(line)) {
      const w = width(g);
      if (n + w > max && at > from) {
        out.push({ start: from, end: at });
        from = at;
        n = 0;
      }
      at += g.length;
      n += w;
    }
    out.push({ start: from, end: at });
    start += line.length + 1;
  }
  return out;
}

/** The screen row and cell of the cursor within `editLines`. */
export function cursorOf(e: Edit, cols: number): { row: number; col: number } {
  const lines = editLines(e.text, cols);
  let row = lines.findIndex((l) => e.pos >= l.start && e.pos <= l.end);
  // On a wrapped line's end the cursor is at the start of the next one.
  if (lines[row + 1]?.start === e.pos) row++;
  return { row, col: width(e.text.slice(lines[row]!.start, e.pos)) };
}

/** No character a reader sees is longer than this: the rest of a long text need not be looked at. */
const NEAR = 200;
const before = (e: Edit): number => (e.pos === 0 ? 0 : e.pos - (graphemes(e.text.slice(Math.max(0, e.pos - NEAR), e.pos)).at(-1)?.length ?? 1));
const after = (e: Edit): number => (e.pos >= e.text.length ? e.pos : e.pos + (graphemes(e.text.slice(e.pos, e.pos + NEAR))[0]?.length ?? 1));

function vertical(e: Edit, by: number, cols: number): Edit {
  const at = cursorOf(e, cols);
  const l = editLines(e.text, cols)[at.row + by];
  if (!l) return { ...e, pos: by < 0 ? 0 : e.text.length };
  let pos = l.start;
  for (const g of graphemes(e.text.slice(l.start, l.end))) {
    if (width(e.text.slice(l.start, pos)) >= at.col) break;
    pos += g.length;
  }
  return { ...e, pos };
}

const insert = (e: Edit, s: string): Edit => ({ text: e.text.slice(0, e.pos) + s + e.text.slice(e.pos), pos: e.pos + s.length });
const cut = (e: Edit, from: number, to: number): Edit => ({ text: e.text.slice(0, from) + e.text.slice(to), pos: from });

/** The edit after a key, or undefined when the key is none of text entry's. `multi` takes line breaks. */
export function editKey(e: Edit, k: Key, o: { multi: boolean; cols: number }): Edit | undefined {
  if (isChar(k)) return insert(e, k.name);
  const lineStart = e.pos === 0 ? 0 : e.text.lastIndexOf('\n', e.pos - 1) + 1;
  const nl = e.text.indexOf('\n', e.pos);
  const lineEnd = nl < 0 ? e.text.length : nl;
  switch (k.name) {
    case 'paste': {
      // What is pasted goes into the bead: no control characters there either.
      const text = cleanText(k.text ?? '').replaceAll('\ufffd', '');
      return insert(e, o.multi ? text : text.replace(/\s*\n\s*/g, ' ').trim());
    }
    case 'enter': return o.multi ? insert(e, '\n') : undefined;
    case 'backspace': return cut(e, before(e), e.pos);
    case 'delete': return cut(e, e.pos, after(e));
    case 'left': return { ...e, pos: before(e) };
    case 'right': return { ...e, pos: after(e) };
    case 'home': case 'ctrl-a': return { ...e, pos: lineStart };
    case 'end': case 'ctrl-e': return { ...e, pos: lineEnd };
    case 'ctrl-u': return cut(e, lineStart, e.pos);
    case 'ctrl-k': return cut(e, e.pos, lineEnd);
    case 'ctrl-w': return cut(e, e.text.slice(0, e.pos).search(/\S*\s*$/), e.pos);
    case 'up': return o.multi ? vertical(e, -1, o.cols) : undefined;
    case 'down': return o.multi ? vertical(e, 1, o.cols) : undefined;
    default: return undefined;
  }
}
