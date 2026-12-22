// A program in a real pty with a small terminal behind it: enough of a terminal to read what is on screen.
import assert from 'node:assert/strict';
import { graphemes, width } from '../../src/tui/text.ts';
import { loadNodePty, type PtyProcess } from '../../src/host/terminals.ts';

/** The normal and the alternate screen, as cells, after the output written so far. Unknown sequences are ignored. */
export class Vt {
  raw = '';
  alt = false;
  cursor = true;
  #rows: string[][] = [];
  #row = 0;
  #col = 0;

  write(s: string): void {
    this.raw += s;
    for (const m of s.matchAll(/\x1b\[([?<>=0-9;]*)([A-Za-z])|\x1b[>=78]|[\r\n]|[^\x1b\r\n]+|\x1b/g)) {
      const [all, args = '', op] = m;
      if (op === undefined) {
        if (all === '\r') this.#col = 0;
        else if (all === '\n') this.#row++;
        else if (!all.startsWith('\x1b')) this.#put(all);
      } else if (op === 'H') [this.#row, this.#col] = [Number(args.split(';')[0] || 1) - 1, Number(args.split(';')[1] || 1) - 1];
      else if (op === 'J') this.#rows = [];
      else if (op === 'K') this.#rows[this.#row] = [];
      else if (args === '?1049') {
        this.alt = op === 'h';
        this.#rows = [];
        this.#row = this.#col = 0;
      } else if (args === '?25') this.cursor = op === 'h';
    }
  }

  #put(s: string): void {
    const row = (this.#rows[this.#row] ??= []);
    for (const g of graphemes(s)) {
      while (row.length < this.#col) row.push(' ');
      row[this.#col++] = g;
      for (let i = 1; i < width(g); i++) row[this.#col++] = '';
    }
  }

  get text(): string {
    return Array.from(this.#rows, (r) => (r ?? []).join('').trimEnd()).join('\n');
  }
}

export type Pty = { vt: Vt; p: PtyProcess; code: Promise<number>; see(re: RegExp, what?: string): Promise<void>; type(s: string): void };

export async function inPty(file: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv; cols?: number; rows?: number }): Promise<Pty> {
  const pty = await loadNodePty();
  assert.ok('spawn' in pty, 'node-pty loads');
  const p = pty.spawn(file, args, { cwd: o.cwd, env: { ...o.env, TERM: o.env.TERM ?? 'xterm-256color' }, cols: o.cols ?? 80, rows: o.rows ?? 24 });
  const vt = new Vt();
  let exited: number | undefined;
  p.onData((d) => vt.write(d));
  const code = new Promise<number>((resolve) => p.onExit((e) => resolve((exited = e.exitCode))));
  return {
    vt,
    p,
    code,
    type: (s) => p.write(s),
    async see(re, what = String(re)) {
      const until = Date.now() + 20_000;
      while (!re.test(vt.text)) {
        if (Date.now() > until || exited !== undefined) assert.fail(`never saw ${what}; the screen is:\n${vt.text}\nexit code: ${exited}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}
