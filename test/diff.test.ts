import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCtx } from '../src/cli/ctx.ts';
import type { BranchMode } from '../src/core/config.ts';
import { Model } from '../src/cockpit/model.ts';
import { createServer } from '../src/cockpit/server.ts';
import { DIFF_LIMITS, beadDiff, parseDiff, type BeadDiff, type DiffKind, type DiffLimits } from '../src/core/diff.ts';
import { branchesOf, repoOf } from '../src/core/facts.ts';
import { recordStart } from '../src/core/sessions.ts';
import { baseEnv } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

const WIN = process.platform === 'win32';

function git(dir: string, ...args: string[]): string {
  const r = spawnSync('git', ['-C', dir, '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

const put = (dir: string, name: string, text: string | Buffer) => writeFileSync(join(dir, name), text);
const lines = (n: number, tag = 'line') => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}\n`).join('');

function commit(dir: string, msg: string): void {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', msg);
}

/** `<ws>/my app` on main, pushed to a bare origin with origin/HEAD set. The name has a space on purpose. */
function makeRepo(ws = tmpDir('strand-diff-test-')): { ws: string; dir: string } {
  const dir = join(ws, 'my app');
  git(ws, 'init', '-q', '-b', 'main', dir);
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'core.autocrlf', 'false');
  put(dir, 'keep.txt', lines(20));
  put(dir, 'old name.txt', lines(20, 'moved'));
  put(dir, 'gone.txt', 'gone\n');
  put(dir, '.gitignore', 'ignored/\n');
  commit(dir, 'base');
  git(ws, 'init', '-q', '--bare', '-b', 'main', join(ws, 'origin.git'));
  git(dir, 'remote', 'add', 'origin', join(ws, 'origin.git'));
  git(dir, 'push', '-q', 'origin', 'main');
  git(dir, 'fetch', '-q', 'origin');
  git(dir, 'remote', 'set-head', 'origin', 'main');
  return { ws, dir };
}

const read = (dir: string, kind: DiffKind, labels: string[] = ['repo:my app', 'branch:feat/mine'], limits?: DiffLimits) =>
  beadDiff({ labels, repo: repoOf({ labels }), branches: branchesOf(labels), dir }, kind, limits);

function shown(d: BeadDiff) {
  assert.equal(d.state, 'diff', JSON.stringify(d));
  return d as Extract<BeadDiff, { state: 'diff' }>;
}
const names = (d: BeadDiff) => shown(d).files.map((f) => `${f.status} ${f.path}`);
const message = (d: BeadDiff) => (d.state === 'none' ? d.message : assert.fail(`a diff: ${JSON.stringify(d)}`));

/** Every file of the repo with its content and mtime, `.git` included. */
function fingerprint(dir: string): string {
  const h = createHash('sha256');
  for (const e of readdirSync(dir, { recursive: true, withFileTypes: true }).sort((a, b) => (join(a.parentPath, a.name) < join(b.parentPath, b.name) ? -1 : 1))) {
    const p = join(e.parentPath, e.name);
    h.update(p);
    if (e.isFile()) h.update(readFileSync(p)).update(String(statSync(p).mtimeMs));
  }
  return h.digest('hex');
}

test('AT-2 Branch shows what the branch changed since it left the default branch, and nothing else', async () => {
  const { dir } = makeRepo();
  git(dir, 'switch', '-q', '-c', 'feat/mine');
  put(dir, 'mine.txt', 'mine\n');
  commit(dir, 'mine');
  // main moves on, another branch exists, and HEAD is a merge of both, as in a GitButler workspace.
  git(dir, 'switch', '-q', 'main');
  put(dir, 'upstream.txt', 'up\n');
  commit(dir, 'upstream');
  git(dir, 'push', '-q', 'origin', 'main');
  git(dir, 'fetch', '-q');
  git(dir, 'switch', '-q', '-c', 'feat/other');
  put(dir, 'other.txt', 'other\n');
  commit(dir, 'other');
  git(dir, 'switch', '-q', '-c', 'gitbutler/workspace');
  git(dir, 'merge', '-q', '--no-ff', '-m', 'workspace', 'feat/mine');
  put(dir, 'keep.txt', 'uncommitted\n');
  const d = shown(await read(dir, 'branch'));
  assert.deepEqual(names(d), ['added mine.txt']);
  assert.equal(d.branch, 'feat/mine');
  assert.equal(d.base, 'origin/main');
  assert.equal(d.files[0]!.added, 1);
  assert.equal(d.files[0]!.removed, 0);
  assert.match(d.files[0]!.patch!, /^diff --git a\/mine\.txt b\/mine\.txt\n[\s\S]*\n\+mine\n$/);

  // The default branch merged into the bead's branch does not show as its work.
  git(dir, 'stash', '-q');
  git(dir, 'switch', '-q', 'feat/mine');
  git(dir, 'merge', '-q', '-m', 'catch up', 'origin/main');
  assert.deepEqual(names(await read(dir, 'branch')), ['added mine.txt']);
});

test('AT-2 a branch that is only on the remote is read there; of several, the one with work is shown', async () => {
  const { dir } = makeRepo();
  git(dir, 'branch', 'feat/done');
  git(dir, 'switch', '-q', '-c', 'feat/mine');
  put(dir, 'mine.txt', 'mine\n');
  commit(dir, 'mine');
  const labels = ['repo:my app', 'branch:feat/mine', 'branch:feat/done'];
  const d = shown(await read(dir, 'branch', labels));
  assert.equal(d.branch, 'feat/mine');
  assert.deepEqual(d.others, ['feat/done']);
  git(dir, 'push', '-q', 'origin', 'feat/mine');
  git(dir, 'switch', '-q', 'main');
  git(dir, 'branch', '-q', '-D', 'feat/mine');
  assert.deepEqual(names(await read(dir, 'branch')), ['added mine.txt']);
});

test('AT-2 work that is only on origin wins over an empty local branch, and the others are always named', async () => {
  const { dir } = makeRepo();
  git(dir, 'switch', '-q', '-c', 'feat/mine');
  put(dir, 'mine.txt', 'mine\n');
  commit(dir, 'mine');
  git(dir, 'push', '-q', 'origin', 'feat/mine');
  git(dir, 'switch', '-q', 'main');
  git(dir, 'branch', '-q', '-D', 'feat/mine');
  git(dir, 'branch', 'feat/empty');
  const labels = ['repo:my app', 'branch:feat/mine', 'branch:feat/empty'];
  const d = shown(await read(dir, 'branch', labels));
  assert.equal(d.branch, 'feat/mine');
  assert.deepEqual(d.others, ['feat/empty']);
  // The same name here with nothing on it: the work on origin is what counts.
  git(dir, 'branch', '--no-track', 'feat/mine', 'main');
  assert.deepEqual(names(await read(dir, 'branch')), ['added mine.txt']);
  // Nothing to show: the message names the other branch too.
  for (const [other, last, why] of [['feat/lost', 'feat/empty', /^The branch feat\/empty has no changes/], ['feat/empty', 'feat/lost', /^The branch feat\/lost is not in/]] as const) {
    const n = await read(dir, 'branch', ['repo:my app', `branch:${other}`, `branch:${last}`]);
    assert.match(message(n), why);
    assert.deepEqual(n.others, [other]);
  }
});

test('AT-3 Uncommitted shows changed, staged and new files, not ignored ones or a repo inside', async () => {
  const { dir } = makeRepo();
  put(dir, 'keep.txt', lines(21));
  put(dir, 'staged.txt', 'staged\n');
  git(dir, 'add', 'staged.txt');
  put(dir, 'new é "q".txt'.replace(/"/g, WIN ? '' : '"'), 'one\ntwo\n');
  put(dir, 'empty.txt', '');
  mkdirSync(join(dir, 'ignored'));
  put(dir, 'ignored/secret.txt', 'no');
  git(dir, 'init', '-q', join(dir, 'nested'));
  put(dir, 'nested/x.txt', 'x');
  // Only its time changed.
  utimesSync(join(dir, 'gone.txt'), new Date(2020, 1, 1), new Date(2020, 1, 1));
  const d = shown(await read(dir, 'uncommitted', ['repo:my app']));
  assert.deepEqual(names(d).sort(), ['added empty.txt', `added new é ${WIN ? 'q' : '"q"'}.txt`, 'added staged.txt', 'modified keep.txt']);
  const fresh = d.files.find((f) => f.path.startsWith('new'))!;
  assert.equal(fresh.added, 2);
  assert.match(fresh.patch!, /\n\+one\n\+two\n$/);
  assert.equal(d.files.find((f) => f.path === 'empty.txt')!.patch, undefined);
});

test('AT-3 a repo with no commit yet shows its files as new', async () => {
  const ws = tmpDir('strand-diff-test-');
  const dir = join(ws, 'fresh');
  git(ws, 'init', '-q', dir);
  assert.match(message(await read(dir, 'uncommitted', ['repo:fresh'])), /no uncommitted changes/);
  put(dir, 'a.txt', 'a\n');
  assert.deepEqual(names(await read(dir, 'uncommitted', ['repo:fresh'])), ['added a.txt']);
});

test('AT-5 renamed, deleted and binary files show as such', async () => {
  const { dir } = makeRepo();
  renameSync(join(dir, 'old name.txt'), join(dir, 'new name.txt'));
  rmSync(join(dir, 'gone.txt'));
  put(dir, 'pic.bin', Buffer.from([1, 0, 2, 0, 3]));
  const check = (d: BeadDiff) => {
    const by = Object.fromEntries(shown(d).files.map((f) => [f.path, f]));
    assert.deepEqual(by['new name.txt'], { path: 'new name.txt', from: 'old name.txt', status: 'renamed', added: 0, removed: 0 });
    assert.equal(by['gone.txt']!.status, 'deleted');
    assert.equal(by['gone.txt']!.removed, 1);
    assert.deepEqual(by['pic.bin'], { path: 'pic.bin', status: 'added', binary: true });
    assert.equal(shown(d).total, 3);
  };
  check(await read(dir, 'uncommitted'));
  git(dir, 'switch', '-q', '-c', 'feat/mine');
  commit(dir, 'moves');
  check(await read(dir, 'branch'));
});

test('AT-5 a file that became a link keeps both parts, and the files after it keep their own', { skip: WIN ? 'links need a privilege on Windows' : false }, async () => {
  const { dir } = makeRepo();
  rmSync(join(dir, 'gone.txt'));
  symlinkSync('keep.txt', join(dir, 'gone.txt'));
  put(dir, 'z.txt', 'z\n');
  const d = shown(await read(dir, 'uncommitted'));
  assert.deepEqual(names(d), ['type gone.txt', 'added z.txt']);
  assert.equal(d.files[0]!.patch!.match(/^diff --git /gm)!.length, 2);
  assert.match(d.files[1]!.patch!, /^diff --git a\/z\.txt/);
});

test('AT-5 a file in conflict shows with its markers, and the other files keep their own part', async () => {
  const { dir } = makeRepo();
  git(dir, 'switch', '-q', '-c', 'feat/mine');
  put(dir, 'keep.txt', 'mine\n');
  commit(dir, 'mine');
  git(dir, 'switch', '-q', 'main');
  put(dir, 'keep.txt', 'theirs\n');
  commit(dir, 'theirs');
  spawnSync('git', ['-C', dir, 'merge', 'feat/mine']);
  put(dir, 'a.txt', 'a\n');
  put(dir, 'z.txt', 'z\n');
  const d = shown(await read(dir, 'uncommitted'));
  assert.deepEqual(names(d), ['added a.txt', 'modified keep.txt', 'added z.txt']);
  assert.match(d.files[0]!.patch!, /\+a\n$/);
  assert.match(d.files[1]!.patch!, /<<<<<<</);
  assert.match(d.files[2]!.patch!, /\+z\n$/);
});

test('AT-5 a conflict where the other side deleted the file leaves the other files their code', async () => {
  const { dir } = makeRepo();
  git(dir, 'switch', '-q', '-c', 'feat/mine');
  rmSync(join(dir, 'keep.txt'));
  commit(dir, 'delete it');
  git(dir, 'switch', '-q', 'main');
  put(dir, 'keep.txt', 'ours\n');
  commit(dir, 'change it');
  spawnSync('git', ['-C', dir, 'merge', 'feat/mine']);
  put(dir, 'gone.txt', 'edited\n');
  put(dir, 'z.txt', 'z\n');
  const by = Object.fromEntries(shown(await read(dir, 'uncommitted')).files.map((f) => [f.path, f]));
  assert.match(by['gone.txt']!.patch!, /\+edited\n$/);
  assert.match(by['z.txt']!.patch!, /\+z\n$/);
  // git gives no part and no counts for the file itself.
  assert.deepEqual(by['keep.txt'], { path: 'keep.txt', status: 'modified' });
});

test('AT-5 only a changed file mode is told apart', { skip: WIN ? 'no file modes on Windows' : false }, async () => {
  const { dir } = makeRepo();
  chmodSync(join(dir, 'keep.txt'), 0o755);
  assert.deepEqual(shown(await read(dir, 'uncommitted')).files, [{ path: 'keep.txt', status: 'modified', added: 0, removed: 0, modeChanged: true }]);
});

test('AT-5 a diff too large to show lists its files with their counts', async () => {
  const { dir } = makeRepo();
  put(dir, 'big.txt', lines(50));
  put(dir, 'long.txt', `${'x'.repeat(600)}\n`);
  put(dir, 'small.txt', 'small\n');
  // One file over its own limit: only that one is left out.
  const one = shown(await read(dir, 'uncommitted', undefined, { ...DIFF_LIMITS, fileLines: 40, lineChars: 500 }));
  assert.equal(one.tooLarge, undefined);
  assert.deepEqual(one.files.map((f) => [f.path, f.added, f.tooLarge ?? false, f.patch !== undefined]), [
    ['big.txt', 50, true, false],
    ['long.txt', 1, true, false],
    ['small.txt', 1, false, true],
  ]);
  // The whole diff over a limit, whether git was stopped or the result was counted.
  for (const over of [{ output: 600 }, { lines: 10 }, { chars: 100 }, { shownFiles: 2 }]) {
    const d = shown(await read(dir, 'uncommitted', undefined, { ...DIFF_LIMITS, ...over }));
    assert.equal(d.tooLarge, true, JSON.stringify(over));
    assert.deepEqual(d.files.map((f) => [f.path, f.added, f.patch]), [['big.txt', 50, undefined], ['long.txt', 1, undefined], ['small.txt', 1, undefined]], JSON.stringify(over));
  }
  // More new files than are listed: not read at all.
  const many = shown(await read(dir, 'uncommitted', undefined, { ...DIFF_LIMITS, files: 2 }));
  assert.equal(many.tooLarge, true);
  assert.equal(many.files.length, 2);
  assert.equal(many.total, 3);
  // The tracked changes still come first, and are counted.
  put(dir, 'keep.txt', 'edited\n');
  rmSync(join(dir, 'gone.txt'));
  const mixed = shown(await read(dir, 'uncommitted', undefined, { ...DIFF_LIMITS, files: 2 }));
  assert.deepEqual(names(mixed), ['deleted gone.txt', 'modified keep.txt']);
  assert.equal(mixed.files[0]!.removed, 1);
  assert.equal(mixed.total, 5);
  assert.equal(mixed.tooLarge, true);
});

test('AT-3 an edit of the same size in the second of the commit is seen, also later', async () => {
  // Several repos: whether the write lands in the second of the index is up to the clock.
  const dirs = Array.from({ length: 6 }, () => {
    const { dir } = makeRepo();
    put(dir, 'keep.txt', 'v1\n');
    commit(dir, 'v1');
    put(dir, 'keep.txt', 'v2\n');
    return dir;
  });
  await new Promise((r) => setTimeout(r, 1200));
  for (const dir of dirs) assert.deepEqual(names(await read(dir, 'uncommitted')), ['modified keep.txt']);
});

test('AT-6 nothing to show is a plain message', async () => {
  const { ws, dir } = makeRepo();
  assert.equal(message(await read(dir, 'branch', ['repo:my app'])), 'This bead has no branch yet.');
  assert.match(message(await read(dir, 'branch', ['branch:x'])), /has no repo/);
  assert.match(message(await read(join(ws, 'nowhere'), 'uncommitted', ['repo:nowhere'])), /^The repo folder nowhere is not in the workspace\.$/);
  assert.match(message(await read(dir, 'branch')), /^The branch feat\/mine is not in my app/);
  git(dir, 'branch', 'feat/mine');
  assert.match(message(await read(dir, 'branch')), /^The branch feat\/mine has no changes of its own/);
  assert.equal(message(await read(dir, 'uncommitted')), 'my app has no uncommitted changes.');
  git(dir, 'switch', '-q', '--orphan', 'feat/alone');
  put(dir, 'a.txt', 'a\n');
  commit(dir, 'alone');
  assert.match(message(await read(dir, 'branch', ['repo:my app', 'branch:feat/alone'])), /shares no history with origin\/main/);
  git(dir, 'remote', 'remove', 'origin');
  assert.match(message(await read(dir, 'branch', ['repo:my app', 'branch:feat/alone'])), /has no origin\/main to compare with/);
  // A folder that is no repo, alone or inside another repo.
  mkdirSync(join(ws, 'plain'));
  mkdirSync(join(dir, 'sub'));
  assert.equal(message(await read(join(ws, 'plain'), 'uncommitted', ['repo:plain'])), 'plain is not a git repository.');
  assert.equal(message(await read(join(dir, 'sub'), 'uncommitted', ['repo:sub'])), 'sub is not a git repository.');
});

test('AT-7 a branch label is only ever a ref name', async () => {
  const { dir } = makeRepo();
  for (const bad of ['--output=pwned.txt', '-p', 'main~0', 'main:keep.txt', '../../HEAD', '@{0}', 'a b', '$(id)', '..']) {
    assert.match(message(await read(dir, 'branch', ['repo:my app', `branch:${bad}`])), /is not in my app/, bad);
  }
  assert.equal(git(dir, 'status', '--porcelain'), '');
});

test("AT-7 the user's git config and attributes change nothing and start nothing", { skip: WIN ? 'the marker programs are shell scripts' : false }, async () => {
  const { ws, dir } = makeRepo();
  const marker = join(ws, 'ran');
  const prog = join(ws, 'prog.sh');
  writeFileSync(prog, `#!/bin/sh\necho "$0 $*" >> '${marker}'\ncat "$1" 2>/dev/null\n`);
  chmodSync(prog, 0o755);
  mkdirSync(join(dir, '.git', 'hooks'), { recursive: true });
  put(dir, 'keep.txt', lines(20).replace('line 10\n', 'changed\n\n'));
  put(dir, 'new.txt', 'new\n');
  const plain = await read(dir, 'uncommitted');
  writeFileSync(join(dir, '.git', 'info', 'attributes'), '*.txt diff=evil\n');
  for (const [k, v] of [
    ['diff.external', prog], ['diff.evil.command', prog], ['diff.evil.textconv', prog], ['core.fsmonitor', prog],
    ['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['diff.renames', 'false'], ['diff.context', '9'], ['diff.suppressBlankEmpty', 'true'],
    ['core.quotePath', 'false'], ['color.ui', 'always'], ['color.diff', 'always'], ['core.splitIndex', 'true'], ['core.pager', prog],
  ]) git(dir, 'config', k!, v!);
  writeFileSync(join(dir, '.git', 'hooks', 'post-index-change'), readFileSync(prog), { mode: 0o755 });
  rmSync(marker, { force: true });
  assert.deepEqual(await read(dir, 'uncommitted'), plain);
  assert.throws(() => statSync(marker), /ENOENT/);
});

test('AT-7 choosing among branches starts no signature check', { skip: WIN ? 'the marker program is a shell script' : false }, async () => {
  const { ws, dir } = makeRepo();
  const marker = join(ws, 'gpg-ran');
  const gpg = join(ws, 'gpg.sh');
  writeFileSync(gpg, `#!/bin/sh\necho x >> '${marker}'\ncat > /dev/null\nprintf '\\n[GNUPG:] SIG_CREATED \\n' >&2\nprintf -- '-----BEGIN PGP SIGNATURE-----\\nx\\n-----END PGP SIGNATURE-----\\n'\n`, { mode: 0o755 });
  git(dir, 'config', 'gpg.program', gpg);
  git(dir, 'config', 'log.showSignature', 'true');
  git(dir, 'switch', '-q', '-c', 'feat/mine');
  put(dir, 'mine.txt', 'mine\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-S', '-m', 'signed');
  assert.ok(statSync(marker).size > 0, 'the commit is signed by the stand-in');
  rmSync(marker);
  shown(await read(dir, 'branch', ['repo:my app', 'branch:feat/mine', 'branch:feat/other']));
  assert.throws(() => statSync(marker), /ENOENT/);
});

test('AT-7 reading a diff changes nothing in the repo or its index', async () => {
  const { dir } = makeRepo();
  git(dir, 'switch', '-q', '-c', 'feat/mine');
  put(dir, 'mine.txt', 'mine\n');
  commit(dir, 'mine');
  put(dir, 'keep.txt', 'changed\n');
  put(dir, 'new.txt', 'new\n');
  // A stale index entry is what an index refresh would rewrite.
  utimesSync(join(dir, 'gone.txt'), new Date(2020, 1, 1), new Date(2020, 1, 1));
  const before = fingerprint(dir);
  shown(await read(dir, 'branch'));
  shown(await read(dir, 'uncommitted'));
  assert.equal(fingerprint(dir), before);
});

test('AT-3 CRLF files and core.autocrlf give a diff, not a warning', async () => {
  const { dir } = makeRepo();
  git(dir, 'config', 'core.autocrlf', 'true');
  put(dir, 'crlf.txt', 'a\r\nb\r\n');
  put(dir, 'keep.txt', lines(21).replace(/\n/g, '\r\n'));
  const d = shown(await read(dir, 'uncommitted'));
  assert.deepEqual(names(d), ['added crlf.txt', 'modified keep.txt']);
  assert.equal(d.files[1]!.added, 1);
});

test('parseDiff: an unmerged path is a conflict, and does not shift the parts after it', () => {
  const b = 'diff --git a/b b/b\nindex 1..2 100644\n--- a/b\n+++ b/b\n@@ -1 +1 @@\n-x\n+y\n';
  const files = parseDiff(`:000000 000000 0 0 U\0a\0:100644 100644 1 2 M\0b\x001\t1\tb\0\0* Unmerged path a\n${b}`);
  assert.deepEqual(files, [{ path: 'a', status: 'conflict' }, { path: 'b', status: 'modified', added: 1, removed: 1, patch: b }]);
});

test('parseDiff: parts go to files by name, quoted or renamed, and a part of no known file goes to none', () => {
  const part = (head: string, line: string) => `diff --git ${head}\n@@ -1 +1 @@\n-x\n+${line}\n`;
  const raw = (l: string, ...n: string[]) => `:100644 100644 1 2 ${l}\0${n.join('\0')}\0`;
  const out =
    raw('M', 'a b/a b') + raw('M', 'lost') + raw('R090', 'old', 'new b/é') + raw('M', 'q"\t\\é') + '\0' +
    part('a/a b/a b b/a b/a b', 'one') +
    part('a/old "b/new b/\\303\\251"\nsimilarity index 90%\nrename from old\nrename to "new b/\\303\\251"', 'two') +
    part('"a/q\\"\\t\\\\\\303\\251" "b/q\\"\\t\\\\\\303\\251"', 'three') +
    part('a/who b/who', 'four');
  assert.deepEqual(parseDiff(out).map((f) => [f.path, f.patch?.match(/\+(.*)\n$/)?.[1]]), [['a b/a b', 'one'], ['lost', undefined], ['new b/é', 'two'], ['q"\t\\é', 'three']]);
});

test('parseDiff: content that looks like a header stays content', () => {
  const patch = 'diff --git a/a b/a\nindex 1..2 100644\n--- a/a\n+++ b/a\n@@ -1 +1,2 @@\n-x\n+y\r+diff --git a/z b/z\n+diff --git a/q b/q\n';
  const [f, ...rest] = parseDiff(`:100644 100644 1 2 M\0a\x002\t1\ta\0\0${patch}`);
  assert.equal(rest.length, 0);
  assert.equal(f!.patch, patch);
});

const TOKEN = 'e'.repeat(64);

async function setup(labels: string[], branches: BranchMode = 'gitbutler') {
  const { ws, dir } = makeRepo();
  const home = join(ws, 'home');
  const env: NodeJS.ProcessEnv = { ...baseEnv(), STRAND_WORKSPACE: ws, STRAND_BRANCHES: branches, XDG_CONFIG_HOME: home, APPDATA: home, HOME: home, USERPROFILE: home };
  const asked: string[] = [];
  const beads = {
    listAll: async () => [],
    show: async (id: string) => (asked.push(id), { id, title: 't', status: 'open', priority: 2, issue_type: 'task', labels, dependencies: [] }),
  };
  const errs: string[] = [];
  const ctx = { ...buildCtx(env), err: (m: string) => void errs.push(m), beads: beads as never };
  const app = await createServer({ ctx, token: TOKEN, uiDir: join(ws, 'no-ui'), allowedHosts: 'any', model: new Model(ctx) });
  const get = (url: string, headers: Record<string, string> = { 'x-strand-key': TOKEN }) => app.inject({ method: 'GET', url, headers });
  return { ws, dir, app, get, asked, errs };
}

test('AT-7 the route takes the bead id and which diff, and nothing else', async (t) => {
  const { dir, app, get, asked } = await setup(['repo:my app', 'branch:feat/mine']);
  t.after(() => app.close());
  put(dir, 'new.txt', 'new\n');
  const r = await get('/api/beads/t-1/diff/uncommitted?dir=/etc&repo=other&branch=main');
  assert.equal(r.statusCode, 200);
  assert.deepEqual(names(r.json()), ['added new.txt']);
  assert.match(message((await get('/api/beads/t-1/diff/branch?branch=main')).json()), /The branch feat\/mine is not in/);
  assert.deepEqual(asked, ['t-1', 't-1']);
  for (const url of ['/api/beads/t-1/diff/HEAD', '/api/beads/t-1/diff/--output=x', '/api/beads/--help/diff/branch', '/api/beads/t-1/diff']) {
    assert.equal((await get(url)).statusCode, 404, url);
  }
  assert.equal((await get('/api/beads/t-1/diff/branch', {})).statusCode, 401);
  assert.equal(asked.length, 2);
});

test("a bead in a worktree: Uncommitted reads its own worktree, not the repo folder, and a missing one is a message", async (t) => {
  const { ws, dir, app, get } = await setup(['repo:my app']);
  t.after(() => app.close());
  put(dir, 'in-repo.txt', 'other work\n');
  const wt = join(ws, 'wt', 't-1');
  git(dir, 'worktree', 'add', '-q', '-b', 'feat/mine', wt, 'main');
  assert.equal(message((await get('/api/beads/t-1/diff/uncommitted')).json()), "This bead's worktree has no uncommitted changes.");
  put(wt, 'mine.txt', 'mine\n');
  const d = shown((await get('/api/beads/t-1/diff/uncommitted')).json());
  assert.deepEqual([d.own, d.files.map((f) => f.path)], [true, ['mine.txt']]);
  // The repo folder's changes stay what a bead in GitButler sees.
  assert.equal(shown((await get('/api/beads/t-2/diff/uncommitted')).json()).own, undefined);
  recordStart(join(ws, 'tracker'), { sessionId: '11111111-1111-4111-8111-111111111111', beadId: 't-1', cwd: wt });
  git(dir, 'worktree', 'remove', '--force', wt);
  assert.match(message((await get('/api/beads/t-1/diff/uncommitted')).json()), /has no worktree on this PC/);
});

test('AT-7 a repo label that would leave the workspace is not read', async (t) => {
  const { app, get } = await setup(['repo:../my app', 'branch:main']);
  t.after(() => app.close());
  for (const which of ['branch', 'uncommitted']) assert.match(message((await get(`/api/beads/t-1/diff/${which}`)).json()), /is not in the workspace/);
});

test('a git failure is an error with its reason, not an empty diff', async (t) => {
  const { dir, app, get, errs } = await setup(['repo:my app']);
  t.after(() => app.close());
  writeFileSync(join(dir, '.git', 'index'), 'broken');
  const r = await get('/api/beads/t-1/diff/uncommitted');
  assert.equal(r.statusCode, 500);
  assert.match(r.json().error, /^git could not read the diff: .*index/);
  assert.equal(errs.length, 1);
});
