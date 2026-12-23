import { test } from 'node:test';
import assert from 'node:assert/strict';
import { READ_ON, START_LENGTH, storyStart } from '../src/core/story-start.ts';

const graphemes = (s: string) => [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(s)].map((x) => x.segment);

test('AT-2 the first 100 characters, then an ellipsis when there is more', () => {
  assert.equal(START_LENGTH, 100);
  const exact = 'a'.repeat(100);
  assert.equal(storyStart(exact), exact);
  assert.equal(storyStart(`${exact}b`), `${exact}…`);
  // The 100 are counted after the marks are out. A space at the cut goes, and a word may be cut.
  assert.equal(storyStart(`# **${exact}**`), exact);
  assert.equal(storyStart(`${'a'.repeat(99)} bcd`), `${'a'.repeat(99)}…`);
  assert.equal(storyStart(`${'a'.repeat(98)} bcd`), `${'a'.repeat(98)} b…`);
});

test('AT-2 no character is split: what a reader sees as one counts as one', () => {
  for (const [what, one] of [
    ['a surrogate pair', '😀'],
    ['a family with joiners', '👨‍👩‍👧‍👦'],
    ['a skin tone', '👍🏽'],
    ['a flag', '🇳🇱'],
    ['a flag of tags', '🏴󠁧󠁢󠁥󠁮󠁧󠁿'],
    ['a combining mark', 'e\u0301'],
    ['a syllable of parts', '\u1112\u1161\u11ab'],
  ] as const) {
    assert.equal(storyStart(one.repeat(101)), `${one.repeat(100)}…`, what);
    assert.equal(storyStart('a'.repeat(99) + one), 'a'.repeat(99) + one, what);
    assert.equal(storyStart('a'.repeat(99) + one + 'b'), `${'a'.repeat(99)}${one}…`, what);
  }
});

test('AT-2 line breaks become spaces', () => {
  assert.equal(storyStart('As a buyer,\nI want  a receipt,\r\n\r\n\tso that I can\u00a0claim it.'), 'As a buyer, I want a receipt, so that I can claim it.');
  assert.equal(storyStart('one\\\ntwo  \nthree\u2028four'), 'one two three four');
});

test('AT-2 Markdown marks are taken out', () => {
  for (const [md, text] of [
    ['# A heading\n## Second ##\n\nText', 'A heading Second Text'],
    ['A heading\n===\nSecond\n---\nText', 'A heading Second Text'],
    ['- one\n* two\n  + three\n1. four\n2) five', 'one two three four five'],
    ['- [ ] to do\n- [x] done', 'to do done'],
    ['> quoted\n> > deeper\n> - with a list', 'quoted deeper with a list'],
    ['one\n\n***\n\n- - -\n\n___\ntwo', 'one two'],
    ['**bold** __bold__ *it* _it_ ***both*** ~~gone~~', 'bold bold it it both gone'],
    ['un*believ*able and **bold *with it* inside**', 'unbelievable and bold with it inside'],
    ['see [the guide](https://example.com/a_(b) "Title") and [more][1]\n\n[1]: https://example.com', 'see the guide and more'],
    ['[**bold** link](x) and [![a badge](b.png)](https://example.com)', 'bold link and a badge'],
    ['![a cat](cat.png "Tom") sat', 'a cat sat'],
    ['<https://example.com/x> or <me@example.com>', 'https://example.com/x or me@example.com'],
    ['run `strand new` and `` a`b ``', 'run strand new and a`b'],
    ['`**not bold** [not](a link) <b>`', '**not bold** [not](a link) <b>'],
    ['Before\n```ts\nconst a = b * c * d; // **as it is**\n```\nafter', 'Before const a = b * c * d; // **as it is** after'],
    ['~~~\n# not a heading\n~~~', '# not a heading'],
    ['| Name | What |\n|:---|---:|\n| `a` | **one** |\n| b\\|c | two |', 'Name What a one b|c two'],
    ['Name | What\n--- | ---\na | one\n\nx | y', 'Name What a one x | y'],
    ['<p align="center">Hello<br/>there</p><!-- not\nshown --> <b>you</b>', 'Hello there you'],
    ['a note[^1]\n\n[^1]: the note', 'a note'],
    ['Fish &amp; chips &lt;b&gt; &quot;hot&quot;', 'Fish & chips <b> "hot"'],
    ['\\*not it\\* and \\# this', '*not it* and # this'],
  ] as const) assert.equal(storyStart(md), text, md);
});

test('AT-2 what only looks like a mark stays', () => {
  for (const text of [
    'snake_case_name and __init__.py is 2 * 3 * 4',
    'a < b and c > d, 5*3, ~5 to ~6',
    'strand new <id> with List<Bead>',
    'item [2] of the list (as before)',
    '#hashtag, C# and a #1 choice',
    'a | b, a - b, 2026 - 12',
    'x -> y => z',
  ]) assert.equal(storyStart(text), text === 'snake_case_name and __init__.py is 2 * 3 * 4' ? 'snake_case_name and init.py is 2 * 3 * 4' : text, text);
});

test('AT-3 no story is not the same as a story with no text to show', () => {
  for (const s of [undefined, '', ' \n\t ']) assert.equal(storyStart(s), undefined, JSON.stringify(s));
  for (const s of ['<!-- to do -->', '---', '#', '- ', '\u200b\u202e', '![](a.png)', '```\n```', '[1]: https://example.com']) assert.equal(storyStart(s), '', JSON.stringify(s));
});

test('a label and a colon is text, and only an address makes it a link definition', () => {
  for (const s of ['[TODO]: fix the login page', '[TODO]: done.', '[Note]: remember to', '[a]: b/c and more']) assert.equal(storyStart(s), s);
  for (const d of ['https://example.com', '<a b.html> "Title"', "./a.md 'Title'", '#part (Title)', 'docs/a.md', 'www.example.com']) assert.equal(storyStart(`Text\n\n[1]: ${d}`), 'Text', d);
});

test('what comes after a long part with no text is read, up to a bound', () => {
  assert.equal(storyStart(`<!-- ${'x'.repeat(4100)} -->\nReal story`), 'Real story');
  assert.equal(storyStart(`![](data:image/png;base64,${'A'.repeat(5000)}) Real story`), 'Real story');
  assert.equal(storyStart(`<!-- ${'x'.repeat(READ_ON)} -->\nReal story`), '');
});

test('an escaped mark before a run of backticks', () => {
  assert.equal(storyStart('Write \\```bash to open a block'), 'Write ```bash to open a block');
  assert.equal(storyStart('Use \\``code`` here'), 'Use ``code`` here');
  assert.equal(storyStart('\\``'), '``');
});

test('any mix of marks: no error, at most 100 characters and the ellipsis, none of them split', () => {
  const marks = ['[', ']', '(', ')', '`', '``', '```', '*', '**', '_', '~~', '<', '>', '<b>', '</b>', '<!--', '-->', '|', '\n', '\n\n', '-', ' ', '#', '\\', '!', 'a', 'b c', '&amp;', '1.', '"', '😀', '👩\u200d💻', '\u202e', ':', '=', '\u0301', 'https://a.b/c'];
  let seed = 27;
  const next = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2147483648), Math.floor((seed / 2147483648) * n));
  for (let i = 0; i < 20_000; i++) {
    const s = Array.from({ length: i % 100 === 0 ? 2000 : 1 + next(30) }, () => marks[next(marks.length)]).join('');
    let out: string | undefined;
    assert.doesNotThrow(() => (out = storyStart(s)), JSON.stringify(s));
    assert.ok(graphemes(out ?? '').length <= 101 && (out ?? '').isWellFormed() && !/[\n\u202e]/.test(out ?? ''), JSON.stringify([s, out]));
  }
});

test('control characters and those that turn the direction of the text are taken out', () => {
  assert.equal(storyStart('safe\u202egnp.exe\u2066 a\u0000b\u0007c\u001b[31m'), 'safegnp.exe abc[31m');
  // Text from right to left is as it was, and so is the joiner that some scripts need.
  assert.equal(storyStart('שלום עולם می\u200cخواهم'), 'שלום עולם می\u200cخواهم');
  // A pile of marks on one letter would cover the page.
  assert.ok(storyStart(`a${'\u0301'.repeat(3000)}b`)!.length < 20);
});

test('a huge or hostile story is quick, and at most 100 characters', () => {
  const n = 200_000;
  for (const s of ['[', '![', '[a](', '*', '_a', '**a ', '`', '<', '<!--', '<a ', '> ', '- ', '| ', '|-', '#', '\\', '&', '~~', '\u0301', ' ', '\n', '-\t', '(', '[]', '``` ', '👨‍👩‍👧‍👦', '`a``b'].map((x) => x.repeat(n / x.length)).concat('word '.repeat(n), `${'[a]('.repeat(1000)}${')'.repeat(1000)}`, Array.from({ length: 400 }, (_, i) => '`'.repeat(i)).join(' '))) {
    // The second is read on into, as its first part has no text.
    for (const story of [s, `<!--${' '.repeat(4000)}-->${s}`]) {
      const from = performance.now();
      const out = storyStart(story)!;
      const ms = performance.now() - from;
      assert.ok(ms < 250, `${JSON.stringify(s.slice(0, 12))} took ${ms} ms`);
      assert.ok(graphemes(out).length <= 101, s.slice(0, 12));
    }
  }
});

test('a story longer than what is read ends in an ellipsis', () => {
  assert.equal(storyStart(`Short.${'<b></b>'.repeat(5000)}the end`), 'Short.…');
});
