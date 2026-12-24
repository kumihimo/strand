// How the texts a person reads are written: `design/wording.md` in the docs repo has the words and the rules. This reads
// the source. `npm run test:wording` reads the pages of the app.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sentence } from '../src/core/names.ts';
import { textsOf, type Text } from './fixtures/texts.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (f: string): string => readFileSync(`${ROOT}/${f}`, 'utf8');
const files = (...globs: string[]): string[] => globSync(globs, { cwd: ROOT }).map((f) => f.replaceAll('\\', '/')).sort();

/** One line of the narrowest form (the Edit sheet at its least width) at the size of help. */
const HELP_MAX = 80;

/** Words with another name here, and what to write. Each is matched as a word of a text. */
const WORDS: [RegExp, string][] = [
  [/\bacceptance (criteri\w+|lines?)\b/i, 'criteria'],
  [/\buser stor(y|ies)\b/i, 'story'],
  [/\bspec body\b/i, 'spec'],
  [/\bparent epic\b/i, 'epic'],
  [/\bchild(ren)?( beads?)?\b/i, 'beads in the epic'],
  [/\btickets?\b/i, 'bead'],
  [/\bconversations?\b/i, 'chat or session'],
  [/\bdirector(y|ies)\b/i, 'folder'],
  [/\brepositor(y|ies)\b/i, 'repo'],
  [/\bmerge requests?\b/i, 'pull request'],
  [/\bTUI\b/, 'text UI'],
  [/\bkill(ed|s)?\b/i, 'end or stop'],
  [/\bwait(s|ing)? (on|for) you\b/i, 'needs you'],
  [/\b(invalid|malformed|unauthorized)\b/i, 'what is wrong and what to do'],
  [/\(s\)/, 'the plural, with `plural`'],
];
/** Names with one spelling. A command (`git`, `gh`) is lower case, so Git is not here. */
const NAMES = ['GitButler', 'GitHub', 'Gitea', 'Claude Code', 'Strand', 'Beads database'];

/** What does not follow a rule, and why. A line that no text needs any more fails the test. */
const EXCEPT: { in: RegExp; text: RegExp; why: string }[] = [
  { in: /^src\/host\/(hostfile|idle|journal|kill|log|main|mcp-bridge|protocol|server|terminals|copy|client)\.ts/, text: /^[a-z]/, why: 'the protocol, the start and the log of the session host, which another version may read' },
  { in: /^src\/cockpit\//, text: /^cockpit: /, why: 'a line in the log of the app' },
  { in: /^src\/tui\/views/, text: /^v (chooses|stops)/, why: 'the key it is about' },
  { in: /^src\/hooks\//, text: /^[a-z][^.]*$/, why: 'what failed in a hook, for its line on stderr' },
  { in: /^src\/hooks\/prompt\.ts/, text: /child beads/, why: 'what steers Claude keeps the words of bd' },
  { in: /^src\/hooks\/stop\.ts/, text: /^All acceptance criteria verified$/, why: 'the reason stored when a bead closes' },
  { in: /^src\/tui\//, text: /^(approve|stop|start|start here anyway|y discard.*)$/, why: 'the verb after its key on the bottom line' },
  { in: /^src\/core\/(bd|but|queue-store|state|vendor|migrate-prefix)\.ts|^electron\/(handoff|update)\.ts/, text: /^([a-z]\w*[: ]|SHA256SUMS)/, why: 'a check of our own code or files, for the log' },
  { in: /^src\/core\/(diff|migrate|worktree-git)\.ts/, text: /^(it |its |a file in it|a merge|there is a git repo|session |file not found)/, why: 'a reason that goes on after a colon' },
  { in: /^(ui\/src\/lib\/detail|src\/core\/edit-bead)\.ts/, text: /^(title|story)$/, why: 'the name of a field inside a sentence' },
  { in: /^(src\/cli\/commands\/brief|src\/review\/runs|ui\/src\/components\/(SettingField|TreeCanvas))\.ts/, text: /^(approve spec|review started|another model|no links)$/, why: 'a value that code compares, never shown' },
  { in: /^ui\/src\/lib\/terminal\.ts/, text: /^just now$/, why: 'goes on after "Started"' },
  { in: /^electron\/licences\.ts/, text: /^dugite-native/, why: 'the name of a package' },
];
/** What a line of the command line starts with: its message follows. */
const LABEL = /^(error|warning): /;
/** A command is written as it is typed, at the start too. */
const COMMAND = /^(usage:|(bd|but|claude|gh|git|node|npm|strand)\b)/;
const used = new Set<object>();
const excepted = (t: Text): boolean => {
  const e = EXCEPT.find((x) => x.in.test(t.at) && x.text.test(t.text));
  if (e) used.add(e);
  return e !== undefined;
};

/** The same for the lines of the documents. */
const DOCS: { text: RegExp; why: string }[] = [
  { text: /process tree|\(a process and its tree/, why: 'processes are killed' },
  { text: /http\(s\)/, why: 'http and https' },
];

/** What is wrong with a text. */
function problems(t: Text): string[] {
  const out: string[] = [];
  const plain = t.text.replace(/`[^`]*`|"[^"]*"|https?:\S+/g, '');
  if (t.starts && /^[· ]*\p{Ll}/u.test(t.text.replace(LABEL, '')) && !COMMAND.test(t.text)) out.push('starts in lower case');
  if (t.text.includes('—')) out.push('has an em dash');
  for (const [re, better] of WORDS) if (re.test(plain)) out.push(`says "${re.exec(plain)![0]}", not ${better}`);
  for (const name of NAMES) {
    for (const m of plain.matchAll(new RegExp(`(?<![\\w./@:-])${name}(?![\\w/:-]|\\.\\w)`, 'gi'))) if (m[0] !== name && m[0] !== name.toLowerCase().replace(' ', '')) out.push(`writes ${name} as "${m[0]}"`);
  }
  if (t.help) {
    if (t.text.replaceAll('{}', '').length > HELP_MAX) out.push(`is help of more than ${HELP_MAX} characters`);
    if ((t.text.match(/[.!?](?=\s|$)/g) ?? []).length > 2) out.push('is help of more than two sentences');
  }
  return out;
}

// Not the copies of shadcn, nor what Strand asks of the agents of a review.
const SOURCES = files('ui/src/**/*.{ts,tsx}', 'src/**/*.ts', 'electron/*.ts', 'installer/*.ts').filter((f) => !f.includes('/components/ui/') && f !== 'src/review/prompts.ts');

test('AT-2, AT-4, AT-5 the texts of Strand are written as the wording guide says', () => {
  const wrong = SOURCES.flatMap((f) => textsOf(f, read(f))).flatMap((t) => {
    const p = problems(t);
    return p.length && !excepted(t) ? [`${t.at}: "${t.text.slice(0, 120)}" ${p.join(', ')}`] : [];
  });
  assert.deepEqual(wrong, []);
  assert.deepEqual(EXCEPT.filter((e) => !used.has(e)).map((e) => e.why), [], 'exceptions no text needs');
});

test('AT-5, AT-8 the plugin, the README and AGENTS.md use the same words', () => {
  const docs = files('README.md', 'AGENTS.md', 'CONTRIBUTING.md', 'commands/*.md', 'skills/**/*.md', '.claude-plugin/*.json', 'installer/*.{sh,ps1}');
  assert.ok(docs.length > 15);
  const wrong = docs.flatMap((f) =>
    read(f).split(/\r?\n/).flatMap((line, i) => {
      // Code, the names of files and what a config calls itself are not words of ours.
      const text = line.replace(/`[^`]*`|"[^"]*":|\$STRAND|https?:\S+|\([^)]*\/[^)]*\)/g, '');
      const p = problems({ at: f, text, starts: false, help: false });
      return p.length && !DOCS.some((e) => e.text.test(text)) ? [`${f}:${i + 1}: ${p.join(', ')}`] : [];
    }),
  );
  assert.deepEqual(wrong, []);
});

test('AT-4 `strand help` says at most one short sentence about each command', () => {
  const help = /USAGE = `([^]*?)`;/.exec(read('src/cli/strand.ts'))![1]!.split(/\r?\n/);
  // Only `new` has more: the two forms that approval asks for.
  const lines = help.filter((l) => /^ {6}[A-Z]/.test(l) && !l.includes('--description'));
  assert.ok(lines.length > 10);
  assert.deepEqual(lines.filter((l) => l.trim().length > 100 || (l.match(/[.!](?=\s|$)/g) ?? []).length > 2), []);
});

test('AT-2 no text gets its capitals from CSS', () => {
  const css = files('ui/src/**/*.{tsx,ts,css}').filter((f) => !f.includes('/components/ui/'));
  assert.deepEqual(css.filter((f) => /["'\s](uppercase|capitalize)["'\s]|text-transform/.test(read(f))), []);
});

test('sentence: a capital and a full stop, but not for a bead id, a command or a path, and nothing for nothing', () => {
  assert.equal(sentence('it is locked'), 'It is locked.');
  assert.equal(sentence('Is it?'), 'Is it?');
  for (const t of ['x-1 is closed', 'demo-ab1.2 is closed', 'git was not found', 'src/a.ts is gone']) assert.equal(sentence(t), `${t}.`);
  assert.equal(sentence(''), '');
});

test('the check finds each kind of mistake', () => {
  const found = (src: string) => textsOf('ui/src/x.tsx', src).flatMap(problems).join('; ');
  assert.match(found('const a = <Pill>needs you</Pill>;'), /starts in lower case/);
  assert.match(found("const a = <IconButton label={open ? 'close it' : 'Open'} />;"), /starts in lower case/);
  assert.match(found("const T = { x: { label: 'in review' } };"), /starts in lower case/);
  assert.match(found("throw new Error('bead x is gone');"), /starts in lower case/);
  // What a command prints, what the text UI says and draws, and what the desktop shows.
  assert.match(found("ctx.out('no bead is ready');"), /starts in lower case/);
  assert.match(found("say(s, busy ? 'still reading' : 'Read');"), /starts in lower case/);
  assert.match(found("const a: Line = [[' · session live', 'good']];"), /starts in lower case/);
  assert.match(found("const a = dim('type to search');"), /starts in lower case/);
  assert.match(found("setNotice('saved it');"), /starts in lower case/);
  assert.match(found("dialog.showMessageBox({ buttons: ['quit now', 'Cancel'] });"), /starts in lower case/);
  assert.match(found("new Notification({ title: 'Strand', body: 'a bead waits' });"), /starts in lower case/);
  assert.match(found("const a = <Label>Acceptance criteria</Label>;"), /says "Acceptance criteria", not criteria/);
  assert.match(found('const a = `Made with Gitbutler in ${x}`;'), /writes GitButler as "Gitbutler"/);
  assert.match(found('const a = <p>Saved — reload</p>;'), /em dash/);
  assert.match(found(`const a = <FieldDescription>${'Too long. '.repeat(9)}</FieldDescription>;`), /more than 80 characters.*more than two sentences/);
  assert.equal(found(`const a = <Pill className="flex min-h-0 flex-1">In progress</Pill>; const b = <p>Run <code>git status</code> first.</p>;`), '');
  assert.equal(found("const a = 'x' as const;\r\nconst b = <Label>\r\n  Epic\r\n</Label>;"), '');
});
