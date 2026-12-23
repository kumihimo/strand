// Finds the but, git, bd and strand commands in a shell line. Pure module, no imports.
// A port of PARSER in ~/.claude/hooks/bead-workflow.sh, with a few deliberate differences
// (see the notes next to the tokenizer).

const TOOLS = new Set(['but', 'git', 'bd', 'strand']);
// The CLI's name before the rename to Strand (ADR 0021). An old install still on PATH, or an old checkout's
// sdlc.ts, reads as `strand`, so the gate keeps denying its `approve` and track still sees its `none`.
const LEGACY_CLI = 'sdlc';
// Words that run another command, so the next word may start one.
const SKIPPED_PREFIXES = new Set(['time', 'env', 'command', 'builtin', 'exec', 'nohup', 'sudo', 'xargs', 'timeout', 'setsid']);
// Shell keywords. The word after one may start a command.
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', '!', '{', '}']);
// Prefix words that take flags before the command, and the flags that take a value.
const PREFIX_VALUE_FLAGS: Record<string, string[]> = {
  env: ['-u', '-C'],
  command: [],
  time: ['-f', '-o', '--format', '--output'],
  sudo: ['-u', '-g', '-h', '-p', '-C', '-U', '-r', '-t'],
  nohup: [],
  setsid: [],
  timeout: ['-s', '--signal', '-k', '--kill-after'],
  xargs: ['-I', '-n', '-P', '-d', '-L', '-s', '-E', '-a'],
};
// Prefix flags that describe the next word instead of running it: `command -v git` runs nothing.
const PREFIX_QUERY_FLAGS: Record<string, string[]> = { command: ['-v', '-V'] };
// env flags whose value is itself a command line, split into words (`env -S "git push"`).
const ENV_SPLIT_FLAGS = ['-S', '--split-string'];
// Global flags a tool accepts before its subcommand. Taking a value, and valueless.
// Taken from `bd --help`, `but --help` and `git --help` on this PC.
export const GLOBAL_VALUE_FLAGS: Record<string, string[]> = {
  bd: ['-C', '--directory', '--db', '--actor', '--dolt-auto-commit'],
  git: ['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'],
  but: ['-C', '--current-dir'],
  strand: [],
};
const GLOBAL_BOOL_FLAGS: Record<string, string[]> = {
  bd: ['--json', '-q', '--quiet', '-v', '--verbose', '--readonly', '--sandbox', '--global', '--ignore-schema-skew', '--profile'],
  git: [
    '--no-pager', '-P', '-p', '--paginate', '--bare', '--no-replace-objects', '--no-lazy-fetch',
    '--no-optional-locks', '--no-advice', '--literal-pathspecs', '--glob-pathspecs',
    '--noglob-pathspecs', '--icase-pathspecs',
  ],
  but: ['--json'],
  strand: [],
};
const POSIX_SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const POWERSHELLS = new Set(['pwsh', 'powershell']);
// node flags that take a value, and flags after which the next word is code, not a script.
const NODE_VALUE_FLAGS = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '--env-file', '--env-file-if-exists',
]);
const NODE_CODE_FLAGS = new Set(['-e', '--eval', '-p', '--print']);
const PUNCTUATION = ';&|()';

// bd update flags that take a value, so the bead id is the first word that is none of these.
// The bash hook's list, then the value flags it missed (from `bd update --help`).
export const UPDATE_VALUE_FLAGS: string[] = (
  '-s --status --add-label --remove-label --set-labels --title -d --description --notes ' +
  '--design --acceptance --assignee -a -p --priority --parent --session --due --defer ' +
  '-e --estimate --type -t ' +
  '--append-notes --external-ref --spec-id --metadata --set-metadata --unset-metadata ' +
  '--body-file --design-file --await-id'
).split(' ');

interface Token {
  text: string;
  separator: boolean;
  nested?: string[]; // command substitutions inside double quotes, which run before the word's command
}

// Drops heredoc bodies and joins the rest with newlines. A heredoc body is data, not commands.
function stripHeredocs(line: string): string {
  const kept: string[] = [];
  let ends: string | undefined;
  for (const row of line.split(/\r?\n/)) {
    if (ends !== undefined) {
      if (row.trim() === ends) ends = undefined;
      continue;
    }
    kept.push(row);
    // (?<!<) so that a here-string (<<<word) is not mistaken for a heredoc.
    // $((a<<b)) is an arithmetic shift, not a heredoc.
    const tag = /(?<!<)<<-?\s*['"]?(\w+)/.exec(row.replace(/\$\(\(.*?\)\)/g, ''));
    if (tag) ends = tag[1];
  }
  return kept.join('\n');
}

// The index of the ")" that closes the "(" at open, skipping quoted text and escapes; -1 if none.
function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      i++;
    } else if (c === "'") {
      i = text.indexOf("'", i + 1);
      if (i < 0) return -1;
    } else if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
      if (i >= text.length) return -1;
    } else if (c === '(') {
      depth++;
    } else if (c === ')' && --depth === 0) {
      return i;
    }
  }
  return -1;
}

// The index of the backtick that closes the one at open, skipping escapes; -1 if none.
function closingBacktick(text: string, open: number): number {
  for (let i = open + 1; i < text.length; i++) {
    if (text[i] === '\\') i++;
    else if (text[i] === '`') return i;
  }
  return -1;
}

// A POSIX-style shell tokenizer. Differences from Python shlex, on purpose:
// - Outside quotes a backslash escapes only whitespace, quotes, backslash and shell
//   punctuation. Before any other character it stays, so C:\tools\but.exe keeps its path.
// - An unquoted newline separates commands. A newline inside quotes becomes " ; " text.
// - A quoted ";" is a word, not a separator.
// - "#" starts a comment only at the start of a word, and ends at the newline.
// - $(...) and backticks inside double quotes stay in the word and are also kept as nested lines.
// - $((...)) is one word, so an arithmetic << is not a heredoc.
// - A PowerShell here-string (@' or @" ending its line, closed by '@ or "@ at a line start) is one word.
// Returns undefined on a quoting error.
function tokenize(text: string): Token[] | undefined {
  const tokens: Token[] = [];
  let word = '';
  let inWord = false;
  let nested: string[] = [];
  const endWord = () => {
    if (inWord) tokens.push(nested.length ? { text: word, separator: false, nested } : { text: word, separator: false });
    word = '';
    inWord = false;
    nested = [];
  };
  const heredocs: string[] = []; // delimiters waiting for the end of the line
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '\n') {
      endWord();
      tokens.push({ text: ';', separator: true });
      i++;
      for (const delimiter of heredocs.splice(0)) {
        while (i < text.length) {
          let eol = text.indexOf('\n', i);
          if (eol < 0) eol = text.length;
          const row = text.slice(i, eol);
          i = eol + 1;
          if (row.trim() === delimiter) break;
        }
      }
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i++;
    } else if (c === '#' && !inWord) {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (c === '&' && (text[i + 1] === '>' || (inWord && /[<>]$/.test(word)))) {
      word += c; // a redirection (&>file, 2>&1, >&2), not a separator
      inWord = true;
      i++;
    } else if (c === '`') {
      endWord();
      if (text[i + 1] === '\n' || (text[i + 1] === '\r' && text[i + 2] === '\n')) {
        i += text[i + 1] === '\n' ? 2 : 3; // PowerShell line continuation
      } else {
        tokens.push({ text: '`', separator: true }); // command substitution
        i++;
      }
    } else if (PUNCTUATION.includes(c)) {
      endWord();
      let run = '';
      while (i < text.length && PUNCTUATION.includes(text[i])) run += text[i++];
      tokens.push({ text: run, separator: true });
    } else if (c === "'") {
      const close = text.indexOf("'", i + 1);
      if (close < 0) return undefined;
      word += text.slice(i + 1, close);
      inWord = true;
      i = close + 1;
    } else if (c === '"') {
      i++;
      inWord = true;
      for (;;) {
        if (i >= text.length) return undefined;
        const d = text[i];
        if (d === '"') {
          i++;
          break;
        }
        if (d === '\\' && /["\\$`]/.test(text[i + 1] ?? '')) {
          word += text[i + 1];
          i += 2;
        } else if ((d === '$' && text[i + 1] === '(' && text[i + 2] !== '(') || d === '`') {
          const close = d === '`' ? closingBacktick(text, i) : closingParen(text, i + 1);
          if (close < 0) return undefined;
          nested.push(text.slice(d === '`' ? i + 1 : i + 2, close));
          word += text.slice(i, close + 1);
          i = close + 1;
        } else if (d === '\n') {
          word += ' ; ';
          i++;
        } else {
          word += d;
          i++;
        }
      }
    } else if (c === '\\') {
      const next = text[i + 1];
      if (next === undefined) return undefined;
      if (next === '\n' || (next === '\r' && text[i + 2] === '\n')) {
        i += next === '\n' ? 2 : 3; // line continuation
      } else if (/[\s'"\\;&|()<>$`#]/.test(next)) {
        word += next;
        inWord = true;
        i += 2;
      } else {
        word += c;
        inWord = true;
        i++;
      }
    } else if (c === '$' && text[i + 1] === '(' && text[i + 2] === '(' && closingParen(text, i + 1) > 0) {
      const close = closingParen(text, i + 1);
      word += text.slice(i, close + 1); // arithmetic
      inWord = true;
      i = close + 1;
    } else if (c === '@' && hereStringEnd(text, i) > 0) {
      const end = hereStringEnd(text, i);
      word += text.slice(i, end);
      inWord = true;
      i = end;
    } else {
      if (c === '<' && text[i + 1] === '<' && text[i + 2] !== '<' && text[i - 1] !== '<') {
        const tag = /^<<-?[ \t]*['"]?(\w+)/.exec(text.slice(i));
        if (tag) heredocs.push(tag[1]);
      }
      word += c;
      inWord = true;
      i++;
    }
  }
  endWord();
  return tokens;
}

// For a PowerShell here-string opening at at, the index just past its closing '@ or "@; -1 if there is none.
function hereStringEnd(text: string, at: number): number {
  const quote = text[at + 1];
  if (quote !== "'" && quote !== '"') return -1;
  const open = /^[ \t]*\r?\n/.exec(text.slice(at + 2));
  if (!open) return -1;
  const close = text.indexOf(`\n${quote}@`, at + 2 + open[0].length - 1);
  return close < 0 ? -1 : close + 3;
}

function fallbackTokens(line: string): Token[] {
  return stripHeredocs(line)
    .replace(/\n/g, ' ; ')
    .split(/\s+/)
    .filter(Boolean)
    .map((text) => ({ text, separator: [...text].every((ch) => PUNCTUATION.includes(ch)) }));
}

function baseName(word: string): string {
  const base = word.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
  // npm link makes strand.cmd and strand.ps1; Windows tools also come as .exe and .bat.
  // The skill's shorthand for the CLI, which a session may have made a variable of.
  if (/^\$(?:strand|\{strand\})$/.test(base)) return 'strand';
  return base.replace(/\.(exe|cmd|bat|ps1)$/, '');
}

function isCliScript(word: string): boolean {
  const base = word.replace(/\\/g, '/').split('/').pop()!.toLowerCase();
  return base === 'strand.ts' || base === `${LEGACY_CLI}.ts`;
}

// A command and where it runs: the folders to go through from the session's own (a cd, a git -C), or undefined
// when the line does not say in plain words, such as `cd "$DIR"`.
export type Call = { args: string[]; dirs: string[] | undefined };

// Commands that change the folder for the rest of the line. After a pop the folder is unknown.
const CD = new Set(['cd', 'chdir', 'pushd', 'set-location', 'push-location', 'sl']);
const CD_BACK = new Set(['popd', 'pop-location']);
const CD_FLAG = /^(-[LPe@]+|--|-path|-literalpath|\/d)$/i;

// The folders after one more step. An absolute folder is known whatever came before it.
function step(dirs: string[] | undefined, to: string | undefined): string[] | undefined {
  // A ~ is the home folder at the start only: a short Windows name has one later (C:\Users\RUNNER~1).
  if (!to || to.startsWith('-') || /^~|[$`*?%]/.test(to)) return undefined;
  if (/^([A-Za-z]:)?[\\/]/.test(to)) return [to];
  return dirs && [...dirs, to];
}

// Where git itself says it runs: each -C is a step. --git-dir and --work-tree make it unknown.
function gitDirs(command: string[], dirs: string[] | undefined): string[] | undefined {
  const end = command.length - (dropGlobalFlags(command).length - 1);
  for (let i = 1; i < end; i++) {
    const a = command[i]!;
    if (/^--(git-dir|work-tree)\b/.test(a)) return undefined;
    const c = /^-[pP]*C(.*)$/.exec(a);
    if (c) dirs = step(dirs, c[1] || command[++i]);
    else if (GLOBAL_VALUE_FLAGS.git!.includes(a)) i++;
  }
  return dirs;
}

export function parseCommands(line: string): string[][] {
  return parseCalls(line).map((c) => c.args);
}

export function parseCalls(line: string): Call[] {
  return parse(line, []);
}

function parse(line: string, from: string[] | undefined): Call[] {
  const tokens = tokenize(line) ?? fallbackTokens(line);
  const calls: Call[] = [];
  let dirs = from;
  const outer: (string[] | undefined)[] = []; // the folder outside each open ( or `
  let ticked = false;
  let cd: string[] | undefined; // the words after a cd
  let elsewhere = false; // GIT_DIR=... before the command
  let current: string[] | undefined;
  let atStart = true;
  let wantScript = false; // after `node`, looking for strand.ts
  let skipNodeValue = false;
  let prefix: string | undefined; // env, sudo, ...: skip its flags
  let skipPrefixValue = false;
  // After bash, pwsh, ...: looking for -c. 'env': reading the words of env -S.
  let shell: 'posix' | 'ps' | 'env' | undefined;
  let shellString: string[] | undefined; // the words of the -c (or env -S) argument
  const flushShell = () => {
    if (shellString) calls.push(...parse(shellString.join(' '), dirs));
    shellString = undefined;
  };
  const start = (tool: string) => {
    current = [tool];
    calls.push({ args: current, dirs: elsewhere ? undefined : dirs });
  };
  const reset = () => {
    flushShell();
    if (cd) dirs = step(dirs, cd.find((w) => !CD_FLAG.test(w)));
    cd = undefined;
    elsewhere = false;
    current = undefined;
    atStart = true;
    wantScript = false;
    skipNodeValue = false;
    prefix = undefined;
    skipPrefixValue = false;
    shell = undefined;
  };
  for (const token of tokens) {
    // A word that becomes part of a -c string is parsed again with it, so its substitutions are read there.
    const intoString = !current && shellString !== undefined;
    if (token.separator) {
      reset();
      for (const c of token.text) {
        const open = c === '(' || (c === '`' && !ticked);
        if (open) outer.push(dirs);
        else if ((c === ')' || c === '`') && outer.length > 0) dirs = outer.pop();
        if (c === '`') ticked = !ticked;
      }
    } else if (cd) {
      cd.push(token.text);
    } else if (current) {
      current.push(token.text);
    } else if (shellString) {
      shellString.push(token.text);
      if (shell === 'posix') flushShell();
    } else if (shell) {
      const flag = token.text.toLowerCase();
      const wantsString =
        shell === 'posix'
          ? /^-[a-z]*c[a-z]*$/.test(token.text)
          : flag.length >= 2 && '-command'.startsWith(flag);
      if (wantsString) shellString = [];
    } else if (wantScript) {
      if (skipNodeValue) {
        skipNodeValue = false;
      } else if (NODE_VALUE_FLAGS.has(token.text)) {
        skipNodeValue = true;
      } else if (NODE_CODE_FLAGS.has(token.text)) {
        wantScript = false;
        atStart = false;
      } else if (!token.text.startsWith('-')) {
        wantScript = false;
        if (isCliScript(token.text)) {
          start('strand');
        } else {
          atStart = false;
        }
      }
    } else if (atStart) {
      const base = baseName(token.text);
      const split = prefix === 'env' ? ENV_SPLIT_FLAGS.find((f) => token.text === f || token.text.startsWith(f)) : undefined;
      if (prefix && skipPrefixValue) {
        skipPrefixValue = false;
      } else if (split) {
        const value = token.text.slice(split.length).replace(/^=/, '');
        shell = 'env';
        shellString = value ? [value] : [];
      } else if (prefix && PREFIX_QUERY_FLAGS[prefix]?.includes(token.text)) {
        atStart = false;
      } else if (prefix === 'timeout' && /^[\d.]+[smhd]?$/.test(token.text)) {
        // how long: the command comes after it
      } else if (prefix && token.text.startsWith('-')) {
        skipPrefixValue = PREFIX_VALUE_FLAGS[prefix].includes(token.text);
      } else if (token.text.includes('=') || KEYWORDS.has(token.text)) {
        // an assignment or a keyword: the next word may start a command
        if (/^GIT_(DIR|WORK_TREE)=/.test(token.text)) elsewhere = true;
      } else if (base === 'eval') {
        // Its words are a line of their own.
        shell = 'env';
        shellString = [];
      } else if (SKIPPED_PREFIXES.has(base)) {
        prefix = base in PREFIX_VALUE_FLAGS ? base : undefined;
      } else if (TOOLS.has(base) || base === LEGACY_CLI) {
        start(base === LEGACY_CLI ? 'strand' : base);
      } else if (CD.has(base)) {
        cd = [];
      } else if (CD_BACK.has(base)) {
        dirs = undefined;
        atStart = false;
      } else if (base === 'node') {
        wantScript = true;
      } else if (POSIX_SHELLS.has(base)) {
        shell = 'posix';
      } else if (POWERSHELLS.has(base)) {
        shell = 'ps';
      } else {
        atStart = false;
      }
    }
    if (token.nested && !intoString) {
      const inner = token.nested.flatMap((sub) => parse(sub, dirs));
      calls.splice(current ? calls.findIndex((c) => c.args === current) : calls.length, 0, ...inner);
    }
  }
  reset();
  return calls.map((c) => ({ args: dropGlobalFlags(c.args), dirs: c.args[0] === 'git' ? gitDirs(c.args, c.dirs) : c.dirs }));
}

// [tool, ...global flags, subcommand, ...rest] becomes [tool, subcommand, ...rest].
// Only flags before the subcommand go. Idempotent.
function dropGlobalFlags(command: string[]): string[] {
  const tool = command[0];
  const withValue = GLOBAL_VALUE_FLAGS[tool] ?? [];
  const valueless = GLOBAL_BOOL_FLAGS[tool] ?? [];
  let i = 1;
  while (i < command.length) {
    const a = command[i];
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (withValue.includes(a)) i += 2;
    else if (valueless.includes(name) || withValue.includes(name)) i++;
    else {
      const words = shortFlags(a, withValue, valueless);
      if (words === 0) break;
      i += words;
    }
  }
  return i === 1 ? command : [tool, ...command.slice(i)];
}

// How many words a run of short global flags takes: 1 for -qv and -C<dir>, 2 for -qC <dir>, 0 when one is unknown.
function shortFlags(word: string, withValue: string[], valueless: string[]): number {
  if (!/^-[^-]/.test(word)) return 0;
  for (let i = 1; i < word.length; i++) {
    const flag = `-${word[i]}`;
    if (withValue.includes(flag)) return i === word.length - 1 ? 2 : 1;
    if (!valueless.includes(flag)) return 0;
  }
  return 1;
}

// The value of the first of the given flags in args. Also reads --flag=value.
export function flagValue(args: string[], flags: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0 && flags.includes(a.slice(0, eq))) return a.slice(eq + 1);
    }
    if (flags.includes(a)) return args[i + 1] ?? '';
  }
  return undefined;
}

// Every value of the given flags, in order. Also reads --flag=value.
export function flagValues(args: string[], flags: string[]): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    if (eq > 0 && flags.includes(a.slice(0, eq))) values.push(a.slice(eq + 1));
    else if (flags.includes(a)) values.push(args[i + 1] ?? '');
  }
  return values;
}

// The arguments that are neither a flag nor the value of one of valueFlags. After `--` every one is.
export function positionals(args: string[], valueFlags: string[]): string[] {
  const out: string[] = [];
  let skip = false;
  for (const [i, a] of args.entries()) {
    if (skip) skip = false;
    else if (a === '--') return [...out, ...args.slice(i + 1)];
    else if (valueFlags.includes(a)) skip = true;
    else if (!a.startsWith('-')) out.push(a);
  }
  return out;
}

// The first of them.
export function positional(args: string[], valueFlags: string[]): string | undefined {
  return positionals(args, valueFlags)[0];
}
