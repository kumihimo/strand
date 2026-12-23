// The start of a bead's story as plain text, for the hover over a bead. Pure. The story can be anything: each step reads
// it once, from left to right, and only the first part of a very long one.

/** How many characters are shown. What a reader sees as one is one: an emoji with its joiners, a letter with its marks, a flag. */
export const START_LENGTH = 100;
/** Marks take room too, so more than that is read. */
const READ = 4_000;
/** When there is no text in those, such as a long comment or a picture written out in the story, this many are. */
export const READ_ON = 40_000;
/** Marks on one letter. No script needs more, and a pile of them covers what is above and below. */
const PILE = /(\p{M}{8})\p{M}+/gu;
// Control characters, and those that turn the direction of all text after them. Those that join or part letters stay.
const UNSEEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b\u202a-\u202e\u2060-\u2069\ufeff]/g;

const segmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

/** Nothing for no story. `''` for a story with no text to show, such as only a comment. */
export function storyStart(story: string | undefined): string | undefined {
  if (!story?.trim()) return undefined;
  return cut(story, READ) || (story.length > READ ? cut(story, READ_ON) : '');
}

function cut(story: string, most: number): string {
  // Not half a character, tag or address of a picture at the end of what is read.
  const read = story.length > most ? story.slice(0, most).replace(/[\ud800-\udbff]$|<[^<>]*$|!?\[[^[\]]*\]\([^()\s]*$/, '') : story;
  const text = plain(read).replace(UNSEEN, '').replace(PILE, '$1').replace(/\s+/g, ' ').trim();
  let n = 0;
  for (const { index } of segmenter.segment(text)) if (n++ === START_LENGTH) return `${text.slice(0, index).trimEnd()}…`;
  return text && story.length > most ? `${text}…` : text;
}

/** Markdown without its marks. Not a full parser: a rare form can leave a mark, and none can add one. */
function plain(md: string): string {
  const out: string[] = [];
  /** The lines of one paragraph, item or row: a pair of marks does not reach out of it. */
  let block: string[] = [];
  const end = () => {
    if (block.length) out.push(inline(block.join('\n')));
    block = [];
  };
  let fence = '';
  let table = false;
  const lines = md.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ').split(/\r\n|[\n\r\u2028\u2029]/);
  lines.forEach((raw, i) => {
    const mark = /^[\s>]*(`{3,}|~{3,})/.exec(raw)?.[1];
    if (fence) {
      if (mark?.startsWith(fence)) fence = '';
      else out.push(raw);
      return;
    }
    // A line of three backticks with more of them after it is code in a line, not the start of a block.
    if (mark && !(mark[0] === '`' && raw.slice(raw.indexOf(mark) + mark.length).includes('`'))) {
      end();
      fence = mark;
      return;
    }
    // Quotes and list marks, one in the other.
    let line = raw.replace(/^(?:\s*(?:>|[-*+](?=\s|$)|\d{1,9}[.)](?=\s|$)))+/, '').trim();
    const bare = line.replace(/\s/g, '');
    if (!bare) {
      end();
      table = false;
      return;
    }
    // Underlines of headings, rules, the line under the head of a table, and where links and notes lead.
    if (/^(?:=+|-{2,}|\*{3,}|_{3,})$/.test(bare) || isRule(raw)) return end();
    if (isDivider(bare)) return;
    if (isDefinition(line)) return end();
    if (line !== raw.trim() || line.startsWith('#')) end();
    line = line.replace(/^\[[ xX]\]\s/, '');
    if (/^#{1,6}(?:\s|$)/.test(line)) {
      line = line.replace(/^#+/, '');
      let to = line.length;
      while (line[to - 1] === '#') to--;
      if (/\s/.test(line[to - 1] ?? ' ')) line = line.slice(0, to);
      block.push(line);
      return end();
    }
    table ||= isDivider((lines[i + 1] ?? '').replace(/\s/g, ''));
    if (table || line.startsWith('|')) {
      end();
      for (const cell of line.split(/(?<!\\)\|/)) out.push(inline(cell));
      return;
    }
    block.push(line);
  });
  end();
  return out.join('\n');
}

/** Where a link or a note leads. `[TODO]: fix it` is text: a link needs an address, and only a title in quotes may come after it. */
function isDefinition(line: string): boolean {
  if (/^\[\^[^\]]{1,200}\]:/.test(line)) return true;
  const [, address, rest] = /^\[[^\]]{1,200}\]:\s*(<[^<>]*>|\S+)(.*)$/.exec(line) ?? [];
  return address !== undefined && /^(?:<|[a-z][a-z0-9+.-]*:|[/.#?]|[^./]+[./].)/i.test(address) && /^(?:"[^"]*"|'[^']*'|\([^()]*\))?$/.test(rest!.trim());
}
const isRule = (line: string) => /^(?:-{3,}|\*{3,}|_{3,})$/.test(line.replace(/\s/g, ''));
const isDivider = (bare: string) => /^[|:-]+$/.test(bare) && bare.includes('|') && bare.includes('-');

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };
/** Tags are taken out by name: the app shows any other word in angle brackets as it is, such as `<id>`. */
const TAG = /<\/?(a|abbr|b|big|br|code|del|div|em|font|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|picture|pre|s|small|source|span|strike|strong|sub|summary|details|sup|table|tbody|td|tfoot|th|thead|tr|tt|u|ul|var|video)(?:\s[^<>]*)?\/?>/iy;
const APART = /^(?:br|div|h[1-6]|hr|li|p|td|th|tr)$/i;
const ADDRESS = /<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/iy;
const ENTITY = /&(?:amp|lt|gt|quot|#39|apos|nbsp);/y;
const PUNCTUATION = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;

const at = (re: RegExp, s: string, i: number) => ((re.lastIndex = i), re.exec(s));

/** The marks in a line of text. Code between backticks stays as it is. */
function inline(s: string): string {
  // Where the text goes on after a place that is taken out, and what is there instead.
  const skip = new Map<number, { to: number; put: string }>();
  const runs = new Map<number, number[]>();
  for (const m of s.matchAll(/`+/g)) (runs.get(m[0].length) ?? runs.set(m[0].length, []).get(m[0].length)!).push(m.index);
  const links = closers(s);
  /** Marks of emphasis that wait for their other half. */
  const open: Record<string, { at: number; n: number }[]> = { '*': [], _: [], '~': [] };

  for (let i = 0; i < s.length; ) {
    const known = skip.get(i);
    if (known) {
      i = known.to;
      continue;
    }
    const c = s[i]!;
    let to = i + 1;
    let put: string | undefined;
    if (c === '\\' && (s[i + 1] === '\n' || PUNCTUATION.test(s[i + 1] ?? ''))) {
      to = i + 2;
      put = s[i + 1]!;
    } else if (c === '`') {
      while (s[to] === '`') to++;
      // None when a backslash before it took the first of a longer run.
      const same = runs.get(to - i) ?? [];
      while (same.length && same[0]! < to) same.shift();
      const close = same[0];
      if (close === undefined) put = s.slice(i, to);
      else {
        put = s.slice(to, close).replace(/^\s(.*\S.*)\s$/s, '$1');
        to = close + to - i;
      }
    } else if (c === '!' && s[i + 1] === '[' && linkEnd(s, links, i + 1)) put = '';
    else if (c === '[') {
      const end = linkEnd(s, links, i);
      if (s[i + 1] === '^' && links.has(i)) {
        put = '';
        to = links.get(i)! + 1;
      } else if (end) {
        put = '';
        skip.set(links.get(i)!, { to: end, put: '' });
      }
    } else if (c === '<') {
      const address = at(ADDRESS, s, i);
      const tag = address ? null : at(TAG, s, i);
      if (address) put = address[1]!;
      else if (tag) put = APART.test(tag[1]!) ? ' ' : '';
      if (address ?? tag) to = i + (address ?? tag)![0].length;
    } else if (c === '&') {
      const m = at(ENTITY, s, i);
      if (m) {
        put = ENTITIES[m[0]]!;
        to = i + m[0].length;
      }
    } else if (c === '*' || c === '_' || c === '~') {
      while (s[to] === c) to++;
      emphasis(c, i, to);
      i = to;
      continue;
    }
    if (put !== undefined) skip.set(i, { to, put });
    i = to;
  }

  function emphasis(c: string, from: number, to: number) {
    let n = to - from;
    if (c === '~' && n !== 2) return;
    const [before, after] = [s[from - 1] ?? ' ', s[to] ?? ' '];
    // An underscore inside a word is part of it.
    const closes = !/\s/.test(before) && !(c === '_' && WORD.test(after));
    const opens = !/\s/.test(after) && !(c === '_' && WORD.test(before));
    const waiting = open[c]!;
    while (closes && n > 0 && waiting.length) {
      const first = waiting.at(-1)!;
      const pair = Math.min(first.n, n);
      first.n -= pair;
      skip.set(first.at + first.n, { to: first.at + first.n + pair, put: '' });
      skip.set(to - n, { to: to - n + pair, put: '' });
      n -= pair;
      if (first.n === 0) waiting.pop();
    }
    if (opens && n > 0) waiting.push({ at: to - n, n });
  }

  let out = '';
  for (let i = 0; i < s.length; ) {
    const gap = skip.get(i);
    out += gap ? gap.put : s[i]!;
    i = gap ? gap.to : i + 1;
  }
  return out;
}

/** For each `[` and `(` its closing one. */
function closers(s: string): Map<number, number> {
  const out = new Map<number, number>();
  const open: Record<string, number[]> = { ']': [], ')': [] };
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === '\\') i++;
    else if (c === '[') open[']']!.push(i);
    else if (c === '(') open[')']!.push(i);
    else if (c === ']' || c === ')') {
      const from = open[c]!.pop();
      if (from !== undefined) out.set(from, i);
    }
  }
  return out;
}

/** Where the link that starts at this `[` ends; nothing when it is only a bracket. */
function linkEnd(s: string, pairs: Map<number, number>, from: number): number | undefined {
  const close = pairs.get(from);
  if (close === undefined) return undefined;
  const to = s[close + 1] === '(' || s[close + 1] === '[' ? pairs.get(close + 1) : undefined;
  if (to === undefined) return undefined;
  if (s[close + 1] === '(' && !/^\s*(?:<[^<>]*>|\S*)(?:\s+["'(][\s\S]*)?$/.test(s.slice(close + 2, to).trimEnd())) return undefined;
  return to + 1;
}
