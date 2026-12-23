// Whether a line can be typed into a terminal without anybody's text or question in the way (ADR 0057). The hooks tell
// that Claude Code waits at its prompt. This knows the rest: what was typed into the terminal, and what it showed.
import { passed } from '../core/news.ts';
import { ANSI } from './ansi.ts';

/** What the caller knows from the session index, in ms. */
export type IdleFacts = {
  /** When prompts were sent, oldest first. The last one took all of the text with it. */
  prompts?: number[];
  /** The dialogs since the last one, oldest first: when a hook told that Claude Code asks, and when the first one after it told that it was over. */
  dialogs?: { at: number; over: number }[];
};

/** Refusals that end by themselves, or with the engineer's answer. After any other, only a prompt says that the text is gone. */
export const BUSY = 'the terminal is busy';
export const DIALOG = 'a dialog is open';

/** The terminal must have shown nothing for this long. */
export const QUIET_OUTPUT_MS = 2_000;
/** How much of the last output is kept, in characters: more than the last lines take, with their colours. */
const KEEP = 16 * 1024;
/** How many runs of keys are kept. Past it the oldest two become one, as text. */
const MAX_KEYS = 2_000;
/** A prompt this soon after an Enter is what that Enter sent. A later one came from elsewhere, and says nothing of the text. */
const SENT_MS = 10_000;

/**
 * What a terminal sends of itself: focus, answers to questions about it, and the wheel and moves of a mouse. A click is
 * not among them, since it can choose something.
 */
const REPORTS =
  /\x1b\[[IO]|\x1b\[[?>=][0-9;]*(?:c|u|\$y)|\x1b\[[0-9;]*(?:R|n|\$y)|\x1b\[<(?:3[2-9]|[4-9][0-9]|1[0-9]{2});[0-9]+;[0-9]+[Mm]|\x1b[\]P][^\x07\x1b]*(?:\x07|\x1b\\)/g;
/** Ctrl+S puts the text aside, and Claude Code brings it back after the next prompt. */
const STASH = /\x13|\x1b\[115;5u/;
/**
 * What a key does. `mode` is Shift+Tab, which puts no text into the prompt but can answer a dialog. `move` is an arrow or
 * Tab: they choose in a dialog, but in the prompt they bring back an old one or take a suggestion. Whatever is not on this
 * list is text.
 */
const KINDS = [
  ['enter', /^\r$/],
  ['digit', /^[1-9]$/],
  ['esc', /^\x1b$/],
  ['mode', /^(?:\x1b\[Z)+$/],
  ['move', /^(?:\x1b[[O][A-D]|\t)+$/],
] as const;
type Kind = (typeof KINDS)[number][0] | 'text';
type Key = { kind: Kind; from: number; to: number };

/** The last line of a dialog: what its keys do. In a sentence these words stand behind something else. */
const FOOT = /(?:^|[\u00b7\u2022|]|\s\s)\s*(?:esc|enter)\s*to\s*(?:cancel|select|confirm)/i;
const FOOT_LINES = 3;
/** Its choices, with the mark on one, and no prompt box below them. A prompt that is a list looks the same until that box is drawn. */
const CHOICES = /^\u276f\s*\d+\.\s[^\n]*\n(?:[^\n]*\n)*?\s*\d+\.\s/;
const CHOICE_LINES = 12;
/** What a piece must have for a dialog to begin in it. */
const HINT = /cancel|select|confirm|\u276f/i;

/** The last lines of some output. The cursor can be moved to the next word or line in place of writing a space or a line end. */
function lastLines(raw: string): string[] {
  const text = raw.replace(ANSI, (m) => (/^\x1b\[[\d;]*[ABEFHfd]$/.test(m) ? '\n' : /^\x1b\[\d*C$/.test(m) ? ' '.repeat(Math.min(Number(m.slice(2, -1)) || 1, 200)) : /^\x1b\[\d*G$/.test(m) ? '  ' : ''));
  return text.split(/[\r\n]+/).filter((l) => l.trim() !== '').slice(-CHOICE_LINES);
}

/** Whether a dialog stands at the end of some output. */
function asks(raw: string): boolean {
  const lines = lastLines(raw);
  if (lines.slice(-FOOT_LINES).some((l) => FOOT.test(l))) return true;
  const text = lines.join('\n');
  const mark = text.lastIndexOf('\u276f');
  return mark >= 0 && CHOICES.test(text.slice(mark));
}

export class IdleWatch {
  #keys: Key[] = [];
  #stashed = false;
  #outputAt?: number;
  #out: { at: number; text: string }[] = [];
  #size = 0;
  /** When a dialog was drawn, and until when it stood at the end of the output. */
  #drawn: { from: number; to: number }[] = [];

  input(data: string, now: number): void {
    const keys = data.replace(REPORTS, '');
    if (keys === '') return;
    if (STASH.test(keys)) this.#stashed = true;
    this.#keys.push({ kind: KINDS.find(([, re]) => re.test(keys))?.[0] ?? 'text', from: now, to: now });
    const [a, b] = this.#keys.slice(-2);
    if (b && a!.kind === 'text' && b.kind === 'text') this.#keys.splice(-2, 2, { ...a!, to: now });
    if (this.#keys.length > MAX_KEYS) this.#keys.splice(0, 2, { kind: 'text', from: this.#keys[0]!.from, to: this.#keys[1]!.to });
  }

  output(text: string, now: number): void {
    const before = this.#out.at(-1)?.text.slice(-32) ?? '';
    this.#outputAt = now;
    this.#out.push({ at: now, text });
    this.#size += text.length;
    while (this.#size > KEEP && this.#out.length > 1) this.#size -= this.#out.shift()!.text.length;
    const last = this.#drawn.at(-1);
    const open = last?.to === Infinity;
    if (!open && !HINT.test(before + text)) return;
    const still = asks(this.#out.map((o) => o.text).join(''));
    if (open && (!still || asks(text))) last.to = now;
    if (still && last?.to !== Infinity) this.#drawn.push({ from: now, to: Infinity });
    if (this.#drawn.length > MAX_KEYS) this.#drawn.shift();
  }

  /** Whether a dialog stood at the end of the output then. */
  #shown(t: number): boolean {
    return this.#drawn.some((d) => d.from <= t && t <= d.to);
  }

  /**
   * The keys with those left out that answered a dialog. A dialog is there when a hook told of it and it was drawn. Its
   * keys go from then to the one that closed it, all while it was shown, and before the hook that told that it was over.
   * When that is not certain for all of them, all stay.
   */
  #unanswered({ dialogs = [] }: IdleFacts): Key[] {
    let keys = this.#keys;
    let last: { closed: number; over: number } | undefined;
    for (const { at, over } of dialogs) {
      // Two at once: nothing says which of them took a key.
      const alone = !last || last.over <= at || last.closed < at;
      const first = keys.findIndex((k) => k.from >= at && this.#shown(k.from));
      let end = -1;
      if (alone && first >= 0) {
        let [moved, wrote] = [false, false];
        for (let i = first; i < keys.length; i++) {
          const { kind, to } = keys[i]!;
          if (!this.#shown(to)) break;
          if (kind === 'enter' || (!wrote && kind !== 'text' && kind !== 'move')) {
            end = i;
            break;
          }
          if (kind === 'move') moved = true;
          // A field for text is one that was gone to.
          else if (moved && kind !== 'esc' && kind !== 'mode') wrote = true;
          else break;
        }
      }
      const answered = end >= 0 && keys[end]!.to <= over;
      last = { closed: answered ? keys[end]!.to : Infinity, over };
      if (answered) keys = [...keys.slice(0, first), ...keys.slice(end + 1)];
    }
    return keys;
  }

  /** Why nothing may be typed now, or undefined when it may. */
  refusal(f: IdleFacts, now: number): string | undefined {
    if (this.#stashed) return 'text was put aside';
    let typed = false;
    for (const { kind, from } of this.#unanswered(f)) {
      // Enter alone is no proof: it also takes a file name, starts a new line or answers a dialog. The prompt right after it is.
      if (kind === 'enter') typed &&= this.#shown(from) || !f.prompts?.some((t) => t >= from && t - from <= SENT_MS);
      else if (kind !== 'mode') typed = true;
    }
    if (typed) return 'text may stand in the prompt';
    if (this.#outputAt !== undefined && !passed(this.#outputAt, QUIET_OUTPUT_MS, now)) return BUSY;
    const since = f.prompts?.at(-1) ?? -Infinity;
    if (asks(this.#out.filter((o) => o.at >= since).map((o) => o.text).join(''))) return DIALOG;
    return undefined;
  }
}
