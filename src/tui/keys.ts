// Bytes from the terminal as keys. Pure but for the text it holds between reads.

/** `name` is the character itself for a printable key, else a word such as `up`, `esc`, `ctrl-c`, or `paste` with its text. */
export type Key = { name: string; text?: string };

const CSI: Record<string, string> = { A: 'up', B: 'down', C: 'right', D: 'left', H: 'home', F: 'end', Z: 'shift-tab' };
const TILDE: Record<string, string> = { 1: 'home', 7: 'home', 4: 'end', 8: 'end', 3: 'delete', 5: 'pgup', 6: 'pgdn' };
const PASTE_END = '\x1b[201~';
/** A paste longer than this is cut: no field of a bead takes more. */
export const PASTE_MAX = 200_000;

/** How long to wait for the rest of an escape sequence: a bare Escape is the common case, a split one is not. */
export const ESC_MS = 100;
export const SEQUENCE_MS = 500;

export class KeyReader {
  #held = '';
  #paste: string | undefined;

  /** How long the caller waits for more input before it calls `flush`; undefined when nothing is held. */
  get waitMs(): number | undefined {
    if (this.#paste !== undefined || this.#held === '') return undefined;
    return this.#held === '\x1b' ? ESC_MS : SEQUENCE_MS;
  }

  /** The keys in what was just read. An unfinished sequence is held for the next read. */
  push(chunk: string): Key[] {
    this.#held += chunk;
    const out: Key[] = [];
    while (this.#held !== '') {
      if (this.#paste !== undefined) {
        const end = this.#held.indexOf(PASTE_END);
        // The end mark itself may be split: keep what could be its start.
        const upTo = end >= 0 ? end : Math.max(0, this.#held.length - PASTE_END.length + 1);
        if (this.#paste.length < PASTE_MAX) this.#paste = (this.#paste + this.#held.slice(0, upTo)).slice(0, PASTE_MAX);
        this.#held = this.#held.slice(end >= 0 ? end + PASTE_END.length : upTo);
        if (end < 0) break;
        out.push({ name: 'paste', text: this.#paste });
        this.#paste = undefined;
        continue;
      }
      const n = this.#one(out);
      if (n === 0) break;
      this.#held = this.#held.slice(n);
    }
    return out;
  }

  /** The rest of a sequence did not come: a lone Escape is the Escape key, a broken sequence is nothing. */
  flush(): Key[] {
    if (this.waitMs === undefined) return [];
    const esc = this.#held === '\x1b';
    this.#held = '';
    return esc ? [{ name: 'esc' }] : [];
  }

  /** Read one key from the start of the held text; how many characters it took, 0 when it is not complete. */
  #one(out: Key[]): number {
    const s = this.#held;
    const c = s[0]!;
    if (c !== '\x1b') {
      const char = String.fromCodePoint(s.codePointAt(0)!);
      out.push({ name: plainKey(char) });
      return char.length;
    }
    if (s.length === 1) return 0;
    const next = s[1]!;
    if (next === '[') {
      const m = /^\x1b\[([0-?]*)[ -/]*([@-~])/.exec(s);
      // The Linux console sends F1 to F5 as `ESC [ [ A`.
      if (/^\x1b\[\[/.test(s)) return s.length > 3 ? 4 : 0;
      if (!m) return /^\x1b\[[0-?]*[ -/]*$/.test(s) ? 0 : 2;
      if (m[2] === '~' && m[1] === '200') this.#paste = '';
      else {
        const name = m[2] === '~' ? TILDE[m[1]!.split(';')[0]!] : CSI[m[2]!];
        if (name) out.push({ name });
      }
      return m[0].length;
    }
    if (next === 'O') {
      if (s.length < 3) return 0;
      const name = s[2] === 'M' ? 'enter' : CSI[s[2]!];
      if (name) out.push({ name });
      return 3;
    }
    // A terminal's late answer to a query Claude Code made (OSC, DCS, APC): never keys.
    if (next === ']' || next === 'P' || next === '_' || next === '^') {
      const end = /\x07|\x1b\\/.exec(s.slice(2));
      return end ? 2 + end.index + end[0].length : 0;
    }
    // Escape pressed twice, or Escape and then another sequence.
    if (next === '\x1b') {
      out.push({ name: 'esc' });
      return 1;
    }
    const char = String.fromCodePoint(s.codePointAt(1)!);
    out.push({ name: `alt-${plainKey(char)}` });
    return 1 + char.length;
  }
}

function plainKey(c: string): string {
  if (c === '\r' || c === '\n') return 'enter';
  if (c === '\t') return 'tab';
  if (c === '\x7f' || c === '\b') return 'backspace';
  const code = c.charCodeAt(0);
  if (code >= 1 && code <= 26) return `ctrl-${String.fromCharCode(96 + code)}`;
  // The other controls (Ctrl+Space, Ctrl+\) are no key of ours; never text.
  return code < 32 || (code >= 0x7f && code < 0xa0) ? 'other' : c;
}

/** Whether the key types a character. */
export const isChar = (k: Key): boolean => k.name.length > 0 && [...k.name].length === 1;
