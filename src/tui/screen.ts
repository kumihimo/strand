// The terminal itself: into the full-screen view and back, and painting a frame.
import { toAnsi, type Look } from './text.ts';
import type { Frame } from './views.ts';

/** Alternate screen, no line wrap, bracketed paste, no cursor. */
const ENTER = '\x1b[?1049h\x1b[?7l\x1b[?2004h\x1b[?25l\x1b[0m\x1b[2J';
/** Modes a program we handed the terminal to may have left on: mouse reports, focus reports, application keys. */
const MODES = '\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1004l\x1b[?1l\x1b>';
/**
 * Key encodings it may have left on: the kitty keyboard protocol (drop all it pushed) and xterm's modifyOtherKeys.
 * With either on, Ctrl+C and Escape come as sequences the shell does not know. A terminal that knows neither ignores
 * them.
 */
const KEYS = '\x1b[<99u\x1b[>4;0m';
/** The cursor is saved around it, for a terminal that reads any `CSI u` as "restore the cursor". */
const CALM = `\x1b7${MODES}${KEYS}\x1b8`;
/** Everything ENTER set, undone. Ends the synchronized update a crash may have cut short. The cursor comes back with the last one. */
const LEAVE = KEYS + '\x1b[?2026l\x1b[0m\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l';

export class Screen {
  readonly #write: (s: string) => void;
  readonly #look: Look;
  #shown: string[] = [];
  #on = false;

  constructor(write: (s: string) => void, look: Look) {
    this.#write = write;
    this.#look = look;
  }

  get on(): boolean {
    return this.#on;
  }

  /** Undo the modes a session may have left on the normal screen. A terminal keeps key encodings per screen. */
  calm(): void {
    if (!this.#on) this.#write(CALM);
  }

  enter(): void {
    if (this.#on) return;
    this.#on = true;
    this.#shown = [];
    this.#write(CALM + ENTER);
  }

  /** Give the terminal back as it was. Safe to call twice, and from an exit handler. */
  leave(): void {
    if (!this.#on) return;
    this.#on = false;
    this.#write(LEAVE);
  }

  /** Forget what is shown, so the next paint writes every line: after a resize, or when another program wrote here. */
  clear(): void {
    this.#shown = [];
    if (this.#on) this.#write('\x1b[0m\x1b[2J');
  }

  /**
   * Write the lines that changed. Each is placed on its own, so a character whose width the terminal sees another way
   * moves only the rest of its own line.
   */
  paint(f: Frame, cols: number): void {
    if (!this.#on) return;
    let out = '';
    const lines = f.lines.map((l) => toAnsi(l, cols, this.#look));
    lines.forEach((l, i) => {
      if (l !== this.#shown[i]) out += `\x1b[${i + 1};1H\x1b[2K${l}`;
    });
    this.#shown = lines;
    const cursor = f.cursor ? `\x1b[${f.cursor.row + 1};${f.cursor.col + 1}H\x1b[?25h` : '\x1b[?25l';
    this.#write(`\x1b[?2026h\x1b[?25l${out}${cursor}\x1b[?2026l`);
  }
}

/** Colour unless NO_COLOR is set to anything; ASCII when the locale names a charset that is not UTF-8, or none. */
export function lookOf(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): Look {
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG || '';
  // Node writes to a Windows console in UTF-16, whatever the code page.
  return { color: !env.NO_COLOR, unicode: platform === 'win32' || /utf-?8/i.test(locale) };
}

/** Why the full-screen view cannot run here, if it cannot. */
export function terminalProblem(io: { stdin: { isTTY?: boolean }; stdout: { isTTY?: boolean } }, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | undefined {
  if (!io.stdout.isTTY || !io.stdin.isTTY) return 'strand tui needs a terminal. Use strand brief in a script or a pipe.';
  if (platform !== 'win32' && (!env.TERM || env.TERM === 'dumb')) return `strand tui needs a full-screen terminal, and TERM is ${env.TERM || 'not set'}. Use strand brief here.`;
  return undefined;
}
