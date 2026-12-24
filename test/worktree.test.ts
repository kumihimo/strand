import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { delimiter, dirname, join, relative } from 'node:path';
import { writeBinding } from '../src/core/binding.ts';
import { insideFolder, linkedWorktree, realFolder, repoNameIn, repoFolderOf, resolveFrom, sameFolder } from '../src/core/folders.ts';
import { worktreeReport } from '../src/core/audit.ts';
import { SILENT_MS, enter, leave, markMade, sessionsIn } from '../src/core/presence.ts';
import { listRepos } from '../src/core/repos.ts';
import { entryFor, recordEnd, recordStart } from '../src/core/sessions.ts';
import { beadMode, beadOfWorktree, existingWorktree, worktreeAt, worktreeDir, worktreeOf, type Place } from '../src/core/worktree.ts';
import { currentBranch, ensureWorktree, gitPush, keepReason, sweepWorktrees } from '../src/core/worktree-git.ts';
import { failWith, withRealpath } from './fixtures/realpath.ts';
import { commitFile, git, gitWorkspace, type Workspace } from './fixtures/repo.ts';

const WIN = process.platform === 'win32';
const S1 = '11111111-1111-4111-8111-111111111111';
const S2 = '22222222-2222-4222-8222-222222222222';

const place = (w: Workspace, branches: Place['branches'] = 'worktree'): Place => ({ workspaceRoot: w.ws, trackerDir: w.tracker, branches, butPath: process.execPath });
const never = (line: string) => assert.fail(`warned: ${line}`);
async function make(w: Workspace, id = 't-1', branches: string[] = []): Promise<string> {
  const dir = worktreeDir(w.ws, id);
  await ensureWorktree(w.repo, dir, branches, never);
  return dir;
}
/** A worktree on `feat/x` with one commit; pushed or not. */
async function withBranch(w: Workspace, push: boolean, id = 't-1'): Promise<string> {
  const dir = await make(w, id);
  git(dir, 'switch', '-q', '--no-track', '-c', 'feat/x', 'origin/main');
  commitFile(dir, 'x.txt', 'x\n');
  if (push) await gitPush(dir, 'feat/x');
  return dir;
}
const closed = (...ids: string[]) => new Map(ids.map((id) => [id, { status: 'closed' }]));

test('worktreeDir: <workspace>/wt/<bead id>, and only for an id that is one safe folder name', () => {
  assert.equal(worktreeDir('/w', 'app-1a2.3'), join('/w', 'wt', 'app-1a2.3'));
  for (const id of ['..', '../x', 'a/b', 'a\\b', 'a..b', 'a.', '.a', '', 'c:x', 'nul', 'COM1.x', 'a b']) assert.throws(() => worktreeDir('/w', id), /cannot be a folder name/, id);
});

test('a new worktree starts at the remote default branch as it is now, with no branch, beside an unclean repo folder', async () => {
  const w = gitWorkspace();
  // The remote moved on since the last fetch, and the repo folder is on other work.
  const other = join(w.ws, '..', 'other');
  git(w.ws, 'clone', '-q', w.origin, other);
  git(other, 'config', 'user.name', 'T');
  git(other, 'config', 'user.email', 't@example.invalid');
  commitFile(other, 'new.txt', 'new\n');
  git(other, 'push', '-q', 'origin', 'main');
  git(w.repo, 'switch', '-q', '-c', 'feat/other');
  writeFileSync(join(w.repo, 'a.txt'), 'dirty\n');
  const dir = worktreeDir(w.ws, 't-1');
  assert.equal(await ensureWorktree(w.repo, dir, [], never), true);
  assert.equal(readFileSync(join(dir, 'new.txt'), 'utf8').trim(), 'new');
  assert.equal(await currentBranch(dir), null);
  assert.equal(await ensureWorktree(w.repo, dir, [], never), false, 'the second call finds it');
  assert.equal(readFileSync(join(w.repo, 'a.txt'), 'utf8'), 'dirty\n');
});

test('a worktree is known as its repo by files alone, and is not listed as a repo', async () => {
  const w = gitWorkspace();
  const dir = await make(w);
  mkdirSync(join(dir, 'src'));
  assert.equal(repoFolderOf(join(dir, 'src')), linkedWorktree(dir)!.main);
  assert.equal(repoNameIn(w.ws, join(dir, 'src')), 'my app');
  assert.equal(repoNameIn(w.ws, w.repo), 'my app');
  // One made by hand, directly in the workspace, is not a repo either.
  git(w.repo, 'worktree', 'add', '-q', '--detach', join(w.ws, 'by-hand'));
  assert.deepEqual(listRepos(w.ws), ['my app']);
  assert.equal(worktreeAt(w.ws, join(dir, 'src', 'deep')), dir);
  assert.equal(worktreeAt(w.ws, w.repo), undefined);
});

test('a worktree that was deleted is made again in the same place, on the bead branch', async () => {
  const w = gitWorkspace();
  const dir = await withBranch(w, false);
  rmSync(dir, { recursive: true });
  assert.equal(await ensureWorktree(w.repo, dir, ['feat/x'], never), true);
  assert.equal(await currentBranch(dir), 'feat/x');
  assert.ok(existsSync(join(dir, 'x.txt')));
  // With the local branch gone too, it comes from the remote.
  await gitPush(dir, 'feat/x');
  rmSync(dir, { recursive: true });
  git(w.repo, 'worktree', 'prune');
  git(w.repo, 'branch', '-q', '-D', 'feat/x');
  assert.equal(await ensureWorktree(w.repo, dir, ['feat/x'], never), true);
  assert.equal(await currentBranch(dir), 'feat/x');
});

test('ensureWorktree refuses what is in the way and says what to do', async () => {
  const w = gitWorkspace();
  const dir = worktreeDir(w.ws, 't-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'mine.txt'), 'mine');
  await assert.rejects(ensureWorktree(w.repo, dir, [], never), /is in the way/);
  rmSync(join(dir, 'mine.txt'));
  assert.equal(await ensureWorktree(w.repo, dir, [], never), true, 'an empty folder is filled');

  const second = join(w.ws, 'second');
  git(w.ws, 'clone', '-q', w.origin, second);
  await assert.rejects(ensureWorktree(second, dir, [], never), /is a worktree of .*my app, not of .*second/);

  writeFileSync(join(linkedWorktree(dir)!.gitDir, 'locked'), 'initializing');
  await assert.rejects(ensureWorktree(w.repo, dir, [], never), /half made.*git worktree remove -f -f/);
});

test('a repo folder that is itself a checkout of a bare repo is refused up front', async () => {
  const w = gitWorkspace();
  const odd = join(w.ws, 'odd');
  git(w.origin, 'worktree', 'add', '-q', odd, 'main');
  await assert.rejects(ensureWorktree(odd, worktreeDir(w.ws, 't-1'), [], never), /checkout of a bare repo/);
  assert.deepEqual(listRepos(w.ws), ['my app', 'odd'], 'it is still a repo of the workspace');
});

test('ensureWorktree with no remote branch to start from says so', async () => {
  const w = gitWorkspace();
  git(w.repo, 'remote', 'remove', 'origin');
  const warned: string[] = [];
  await assert.rejects(ensureWorktree(w.repo, worktreeDir(w.ws, 't-1'), [], (l) => warned.push(l)), /has no origin\/main to start a worktree from/);
  assert.match(warned.join(), /Git could not fetch origin/);
});

test('ensureWorktree learns the remote default branch when the repo does not know it', async () => {
  const w = gitWorkspace();
  git(w.repo, 'push', '-q', 'origin', 'main:trunk');
  git(w.origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk');
  git(w.origin, 'branch', '-D', 'main');
  git(w.repo, 'remote', 'set-head', 'origin', '-d');
  git(w.repo, 'fetch', '-q', '--prune', 'origin');
  await make(w);
  assert.equal(git(w.repo, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'), 'origin/trunk');
});

test('offline, the worktree starts from the last fetch with a warning', async () => {
  const w = gitWorkspace();
  renameSync(w.origin, `${w.origin}.away`);
  const warned: string[] = [];
  assert.equal(await ensureWorktree(w.repo, worktreeDir(w.ws, 't-1'), [], (l) => warned.push(l)), true);
  assert.match(warned.join(), /Git could not fetch origin, so the worktree starts from what was fetched last/);
});

test('a post-checkout hook that fails leaves a worktree that is used, with a warning', { skip: WIN }, async () => {
  const w = gitWorkspace();
  const hook = join(w.repo, '.git', 'hooks', 'post-checkout');
  mkdirSync(join(w.repo, '.git', 'hooks'), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\nexit 3\n');
  chmodSync(hook, 0o755);
  const warned: string[] = [];
  assert.equal(await ensureWorktree(w.repo, worktreeDir(w.ws, 't-1'), [], (l) => warned.push(l)), true);
  assert.match(warned.join(), /post-checkout hook failed \(exit 3\)/);
});

test('beadMode: a bead stays in the mode it began in when the setting changes', async () => {
  const w = gitWorkspace();
  const fresh = { id: 't-1', labels: ['repo:my app'] };
  const branched = { id: 't-2', labels: ['repo:my app', 'branch:feat/y'] };
  assert.equal(beadMode(place(w, 'gitbutler'), fresh), 'gitbutler');
  assert.equal(beadMode(place(w), fresh), 'worktree');
  assert.equal(beadMode(place(w), branched), 'gitbutler', 'its branch was made in GitButler');
  const dir = await make(w);
  assert.equal(beadMode(place(w, 'gitbutler'), fresh), 'worktree', 'it has a worktree');
  assert.equal(beadMode(place(w), { ...fresh, labels: [...fresh.labels, 'branch:feat/x'] }), 'worktree');
  // The folder is gone, but its session can still be resumed there.
  recordStart(w.tracker, { sessionId: S1, beadId: 't-1', cwd: dir });
  git(w.repo, 'worktree', 'remove', dir);
  assert.equal(beadMode(place(w, 'gitbutler'), fresh), 'worktree');
  assert.equal(existingWorktree(place(w), 't-1'), undefined);
});

test('a bead whose id changed keeps its worktree through its session; a cwd outside the worktrees folder counts for nothing', async () => {
  const w = gitWorkspace();
  const dir = await make(w, 'old-1');
  recordStart(w.tracker, { sessionId: S1, beadId: 'new-1', cwd: dir });
  recordStart(w.tracker, { sessionId: S2, beadId: 'new-2', cwd: w.repo });
  assert.equal(worktreeOf(place(w), 'new-1'), dir);
  assert.equal(worktreeOf(place(w), 'new-2'), undefined);
  assert.equal(beadOfWorktree(place(w), dir, new Set(['new-1'])), 'new-1');
  assert.equal(entryFor(w.tracker, S1) !== undefined, true);
});

test('sweep removes the worktree of a closed bead whose work is on the remote, and keeps its branch', async () => {
  const w = gitWorkspace();
  const dir = await withBranch(w, true);
  mkdirSync(join(dir, 'ignored'));
  writeFileSync(join(dir, 'ignored', 'x'), 'x');
  assert.deepEqual(await sweepWorktrees(place(w), new Map([['t-1', { status: 'in_progress' }]])), { removed: [], kept: [] });
  assert.deepEqual(await sweepWorktrees(place(w), closed('t-1')), { removed: [{ dir, saved: 0, ignored: ['ignored/'] }], kept: [] });
  assert.equal(existsSync(dir), false);
  assert.equal(git(w.repo, 'worktree', 'list').split('\n').length, 1);
  assert.notEqual(git(w.repo, 'rev-parse', '--verify', 'feat/x'), '');
});

test('sweep never removes uncommitted, unpushed, unfinished, locked or live work', async () => {
  const w = gitWorkspace();
  const dir = await withBranch(w, false);
  const reason = async () => {
    const r = await sweepWorktrees(place(w), closed('t-1'));
    assert.deepEqual(r.removed, []);
    assert.ok(existsSync(join(dir, 'x.txt')));
    return r.kept[0]!.reason;
  };
  assert.equal(await reason(), 'it has commits that are not on the remote');
  await gitPush(dir, 'feat/x');
  writeFileSync(join(dir, 'untracked.txt'), 'u');
  assert.equal(await reason(), 'it has uncommitted changes');
  rmSync(join(dir, 'untracked.txt'));
  git(w.repo, 'worktree', 'lock', dir);
  assert.equal(await reason(), 'it is locked');
  git(w.repo, 'worktree', 'unlock', dir);
  writeFileSync(join(linkedWorktree(dir)!.gitDir, 'MERGE_HEAD'), `${git(dir, 'rev-parse', 'HEAD')}\n`);
  assert.equal(await reason(), 'a merge, rebase or bisect is not finished');
  rmSync(join(linkedWorktree(dir)!.gitDir, 'MERGE_HEAD'));
  // A session of the bead, one bound to it, and one of another bead that sits in the folder.
  recordStart(w.tracker, { sessionId: S1, beadId: 't-1' });
  assert.match(await reason(), /session 11111111 is live/);
  recordEnd(w.tracker, { sessionId: S1 });
  recordStart(w.tracker, { sessionId: S2, beadId: 't-9' });
  writeBinding(w.tracker, S2, { bead: 't-1' });
  assert.match(await reason(), /session 22222222 is live/);
  writeBinding(w.tracker, S2, { bead: 't-9' });
  recordStart(w.tracker, { sessionId: S2, beadId: 't-9', cwd: dir });
  assert.match(await reason(), /session 22222222 is live/);
  recordEnd(w.tracker, { sessionId: S2 });
  assert.equal(await keepReason(w.tracker, 't-1', dir), undefined);
});

test('sweep: a squash merge whose remote branch is gone counts as merged; a commit made after it does not', async () => {
  const w = gitWorkspace();
  const dir = await withBranch(w, true);
  commitFile(w.repo, 'x.txt', 'x\n', 'squashed (#1)');
  git(w.repo, 'push', '-q', 'origin', 'main', ':feat/x');
  git(w.repo, 'fetch', '-q', '--prune', 'origin');
  assert.equal(await keepReason(w.tracker, 't-1', dir), undefined);
  commitFile(dir, 'later.txt', 'later\n');
  assert.equal(await keepReason(w.tracker, 't-1', dir), 'it has commits that are not on the remote');
});

test('insideFolder and resolveFrom: links, a new file, Windows paths and Git Bash drives', { skip: WIN }, () => {
  const w = gitWorkspace();
  symlinkSync(w.ws, `${w.ws}-link`);
  assert.equal(insideFolder(join(`${w.ws}-link`, 'my app', 'new', 'file.ts'), w.repo), true);
  assert.equal(insideFolder(`${w.repo}2`, w.repo), false);
  assert.equal(insideFolder(w.ws, w.repo), false);
  assert.equal(insideFolder('C:\\Dev\\WT\\t-1\\a.ts', 'c:\\dev\\wt\\t-1'), true);
  assert.equal(insideFolder('D:\\dev\\wt\\t-1', 'C:\\dev\\wt\\t-1'), false);
  assert.equal(insideFolder('C:\\dev\\wt\\..x', 'C:\\dev\\wt'), true);
  assert.equal(resolveFrom('C:\\dev', '/c/dev/wt', '../app'), 'C:\\dev\\app'.replace('C', 'c'));
  assert.equal(resolveFrom('/w', 'a', '../b'), '/w/b');
});

test('sameFolder: a link, a folder that is gone, and the ways Windows writes one path', () => {
  for (const [a, b] of [
    ['C:/Users/me/ws/wt/t-1', 'c:\\users\\Me\\ws\\wt\\t-1'], // git's way and Node's
    ['C:\\dev\\app\\', 'C:\\dev\\app'],
    ...(WIN ? [] : [['\\\\Srv\\Share\\app', '//srv/share/app/'] as const]), // Windows would look for the server
    ['C:\\dev\\x\\..\\app', 'C:\\dev\\app'],
  ] as const) assert.equal(sameFolder(a, b, 'win32'), true, `${a} ${b}`);
  assert.equal(sameFolder('C:\\dev\\app', 'D:\\dev\\app', 'win32'), false);
  assert.equal(sameFolder('C:\\dev\\app', 'C:\\dev\\app2', 'win32'), false);
  if (WIN) return;
  const w = gitWorkspace();
  const link = `${w.ws}-link`;
  symlinkSync(w.ws, link);
  assert.equal(sameFolder(join(link, 'my app'), w.repo), true);
  for (const gone of [['wt', 't-1'], ['my app', 'deep', 'er']]) assert.equal(sameFolder(join(link, ...gone), join(w.ws, ...gone)), true, gone.join('/'));
  assert.equal(sameFolder(join(link, 'wt', 't-1'), join(w.ws, 'wt', 't-2')), false);
  assert.equal(realFolder(join(link, 'gone', 'x')), join(realFolder(w.ws), 'gone', 'x'));
});

test('a mapped drive whose share root may not be opened: a new file is still in its folder', async () => {
  // Z: is \\\\srv\\share\\me. Only the workspace in it can be resolved.
  const there = ['\\\\srv\\share\\me\\ws', '\\\\srv\\share\\me\\ws\\repo'];
  for (const code of ['EACCES', 'EPERM', 'ENOENT', 'UNKNOWN']) {
    const disk = (x: string) => {
      const at = x.replace(/^Z:\\/, '\\\\srv\\share\\me\\');
      return there.includes(at) ? at : failWith(at.startsWith(there[0]!) ? 'ENOENT' : code);
    };
    await withRealpath(disk, () => {
      assert.equal(insideFolder('Z:\\ws\\repo\\deep\\new.txt', 'Z:\\ws'), true, code);
      assert.equal(insideFolder('Z:\\ws\\repo\\new.txt', '\\\\srv\\share\\me\\ws'), true, code);
      assert.equal(insideFolder('Z:\\other\\new.txt', 'Z:\\ws'), false, code);
    });
  }
});

test('a share that is away is asked for once, not once for each parent', async () => {
  for (const code of ['ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT']) {
    const asked = await withRealpath(() => failWith(code), () => assert.equal(realFolder('\\\\srv\\share\\a\\b\\c'), '\\\\srv\\share\\a\\b\\c'));
    assert.equal(asked.length, 1, code);
  }
});

test('worktreeAt: in as it was asked, and through a link into the worktree by its real name', { skip: WIN }, async () => {
  const w = gitWorkspace();
  const dir = await make(w);
  mkdirSync(join(dir, 'src'));
  const root = `${w.ws}-link`;
  symlinkSync(w.ws, root);
  const src = join(w.ws, 'S~1');
  symlinkSync(join(dir, 'src'), src);
  assert.equal(worktreeAt(w.ws, join(root, 'wt', 't-1', 'src')), join(root, 'wt', 't-1'));
  assert.equal(worktreeAt(w.ws, src), dir);
  assert.equal(worktreeAt(w.ws, root), undefined);
  assert.equal(worktreeAt(w.ws, join(w.ws, 'wt')), undefined);
  rmSync(dir, { recursive: true });
  assert.equal(worktreeAt(w.ws, dir), dir, 'also when it is gone');
});

/** What a sweep of the closed bead t-1 did. */
const swept = async (w: Workspace) => sweepWorktrees(place(w), closed('t-1'));
const kept = async (w: Workspace): Promise<string | undefined> => (await swept(w)).kept[0]?.reason;
const ago = (file: string, ms: number) => utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));
const noted = (w: Workspace, name: string) => join(w.tracker, '.strand', 'worktrees', name);

test('sweep keeps a worktree while any session is in it, and not for ever after a crash', async () => {
  const w = gitWorkspace();
  const dir = await withBranch(w, true);
  // Two terminals, neither with a bead.
  enter(w.tracker, S1, dir);
  enter(w.tracker, S2, dir);
  leave(w.tracker, S1);
  assert.match((await kept(w)) ?? '', /session 22222222 is live/);
  // After a /clear there is a moment in which no session is there.
  leave(w.tracker, S2, true);
  assert.match((await kept(w)) ?? '', /session 22222222 is live/);
  ago(noted(w, `${S2}@t-1`), SILENT_MS + 1000);
  assert.deepEqual(sessionsIn(w.tracker, dir), []);
  // The same for a session with an index entry that never ended.
  recordStart(w.tracker, { sessionId: S1, beadId: 't-1', cwd: dir });
  assert.match((await kept(w)) ?? '', /session 11111111 is live/);
  ago(join(w.tracker, '.strand', 'sessions', `${S1}.json`), SILENT_MS + 1000);
  assert.equal((await swept(w)).removed.length, 1);
});

for (const flag of ['--skip-worktree', '--assume-unchanged']) {
  test(`sweep keeps a file marked ${flag}, whose edits git status does not show`, async () => {
    const w = gitWorkspace();
    const dir = await withBranch(w, true);
    git(dir, 'update-index', flag, 'a.txt');
    writeFileSync(join(dir, 'a.txt'), 'my edit\n');
    assert.match((await kept(w)) ?? 'removed', /not to look at changes in a.txt/);
  });
}

/** Commits of the worktree that no branch has: one made on a detached HEAD, and one that an amend replaced. */
async function leftBehind(w: Workspace): Promise<{ dir: string; lost: string[] }> {
  const dir = await withBranch(w, false);
  const amended = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'commit', '-q', '--amend', '-m', 'better');
  await gitPush(dir, 'feat/x');
  git(dir, 'switch', '-q', '--detach');
  commitFile(dir, 'one.txt', '1\n');
  commitFile(dir, 'two.txt', '2\n');
  const alone = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'switch', '-q', 'feat/x');
  return { dir, lost: [amended, alone].sort() };
}
const refsOf = (w: Workspace) => git(w.repo, 'for-each-ref', '--format=%(objectname)', 'refs/strand/t-1').split('\n').filter(Boolean).sort();

test('sweep gives the commits only the worktree knew a ref in the repo', async () => {
  const w = gitWorkspace();
  const { dir, lost } = await leftBehind(w);
  assert.deepEqual(await swept(w), { removed: [{ dir, saved: 2, ignored: [] }], kept: [] });
  assert.deepEqual(refsOf(w), lost);
});

test('a worktree older than a day: git writes its new place down when asked in it, and nothing is lost by that', async () => {
  const w = gitWorkspace();
  const { dir, lost } = await leftBehind(w);
  ago(join(linkedWorktree(dir)!.gitDir, 'gitdir'), 3 * 24 * 60 * 60_000);
  assert.equal((await swept(w)).removed[0]?.saved, 2);
  assert.deepEqual(refsOf(w), lost);
  assert.equal(git(w.repo, 'worktree', 'list').split('\n').length, 1);
});

for (const how of ['by another name', 'relative to its own file']) {
  test(`git writes the folder of a worktree ${how}: it is found, and git is asked to forget it by its own name`, { skip: WIN }, async () => {
    const w = gitWorkspace();
    const dir = await make(w);
    const file = join(linkedWorktree(dir)!.gitDir, 'gitdir');
    const link = `${w.ws}-git`;
    symlinkSync(w.ws, link);
    // As git's worktree.useRelativePaths does, which the git here may be too old for.
    const gits = how === 'by another name' ? join(link, 'wt', 't-1') : dir;
    writeFileSync(file, `${how === 'by another name' ? join(gits, '.git') : relative(dirname(file), join(dir, '.git'))}\n`);
    // A git that writes down what it is asked to remove.
    const bin = join(w.ws, '..', 'bin');
    const log = join(bin, 'removed');
    const real = (process.env.PATH ?? '').split(delimiter).map((d) => join(d, 'git')).find((f) => existsSync(f))!;
    mkdirSync(bin);
    writeFileSync(join(bin, 'git'), `#!/bin/sh\n[ "$1 $2" = "worktree remove" ] && printf '%s' "$4" > '${log}'\nexec '${real}' "$@"\n`);
    chmodSync(join(bin, 'git'), 0o755);
    const path = process.env.PATH;
    try {
      process.env.PATH = `${bin}${delimiter}${path}`;
      assert.notEqual(await kept(w), 'git does not list it');
    } finally {
      process.env.PATH = path;
    }
    assert.equal(realFolder(readFileSync(log, 'utf8')), realFolder(dir));
    if (how === 'by another name') assert.equal(readFileSync(log, 'utf8'), gits);
  });
}

test('making a deleted worktree again saves the commits only the old one knew', async () => {
  const w = gitWorkspace();
  const { dir, lost } = await leftBehind(w);
  rmSync(dir, { recursive: true });
  await ensureWorktree(w.repo, dir, ['feat/x'], never);
  assert.deepEqual(refsOf(w), lost);
});

test('sweeps at the same time do not fail and lose nothing', async () => {
  const w = gitWorkspace();
  const ids = ['t-1', 't-2', 't-3', 't-4'];
  for (const id of ids) await make(w, id);
  const all = await Promise.all([1, 2, 3].map(() => sweepWorktrees(place(w), closed(...ids))));
  assert.deepEqual(all.flatMap((r) => r.removed.map((x) => x.dir)).sort(), ids.map((id) => worktreeDir(w.ws, id)), 'each is removed once');
  assert.deepEqual(all.flatMap((r) => r.kept), []);
  assert.deepEqual(readdirSync(join(w.ws, 'wt')), []);
});

test('a folder another run moved aside: left alone while that run lives, moved back or deleted after it died', async () => {
  const w = gitWorkspace();
  const dir = await withBranch(w, true);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  const aside = (pid: number) => join(w.ws, 'wt', `.removed-t-1-${pid}-0123abcd`);
  renameSync(dir, aside(process.ppid));
  await swept(w);
  assert.ok(existsSync(join(aside(process.ppid), 'x.txt')));
  // Dead before git forgot the worktree: it had not looked a last time, so the folder goes back.
  renameSync(aside(process.ppid), aside(dead));
  enter(w.tracker, S1, dir);
  await swept(w);
  assert.ok(existsSync(join(dir, 'x.txt')), 'moved back');
  // Dead after it: only the deleting was left.
  renameSync(dir, aside(dead));
  git(w.repo, 'worktree', 'remove', '--', dir);
  await swept(w);
  assert.equal(existsSync(aside(dead)), false);
});

test('sweep keeps a git repo in an ignored folder, and hand-made ignored files the repo folder has no copy of', async () => {
  const w = gitWorkspace();
  const dir = await withBranch(w, true);
  writeFileSync(join(w.repo, '.git', 'info', 'exclude'), 'ignored/\nnode_modules/\n.env*\n*.local\nnotes.txt\n');
  git(w.ws, 'init', '-q', join(dir, 'ignored', 'deep', 'tool'));
  assert.match((await kept(w)) ?? 'removed', /a git repo in ignored\/deep\/tool/);
  rmSync(join(dir, 'ignored'), { recursive: true });
  for (const f of ['.env', '.env.test', 'settings.local']) {
    writeFileSync(join(dir, f), 'KEY=1\n');
    assert.match((await kept(w)) ?? 'removed', new RegExp(`it has ${f}, which git ignores`));
    writeFileSync(join(w.repo, f), 'KEY=1\n'); // the copy the engineer took it from
  }
  mkdirSync(join(dir, 'node_modules'));
  writeFileSync(join(dir, 'node_modules', 'x'), 'x');
  writeFileSync(join(dir, 'notes.txt'), 'x');
  assert.deepEqual((await swept(w)).removed[0]?.ignored.sort(), ['.env', '.env.test', 'notes.txt', 'settings.local'], 'the rest is named, but for what an install makes');
});

test('a branch that is checked out elsewhere: the worktree starts at its last commit, on no branch', async () => {
  const w = gitWorkspace();
  const child = await withBranch(w, false, 't-2');
  const warned: string[] = [];
  const epic = worktreeDir(w.ws, 't-1');
  assert.equal(await ensureWorktree(w.repo, epic, ['feat/x'], (l) => warned.push(l)), true);
  assert.equal(git(epic, 'rev-parse', 'HEAD'), git(child, 'rev-parse', 'HEAD'));
  assert.equal(await currentBranch(epic), null);
  assert.match(warned.join(), /feat\/x is checked out in/);
  // A merged branch that is taken does not stand in the way of the open one.
  git(w.repo, 'branch', 'feat/a', 'main');
  git(epic, 'switch', '-q', 'feat/a');
  git(child, 'switch', '-q', '--detach');
  const third = worktreeDir(w.ws, 't-3');
  await ensureWorktree(w.repo, third, ['feat/a', 'feat/x'], never);
  assert.equal(await currentBranch(third), 'feat/x');
});

test('beadMode: a bead keeps its worktree mode without the folder and without a session; without but, worktree mode is for every bead', async () => {
  const w = gitWorkspace();
  const child = { id: 't-1', labels: ['repo:my app', 'branch:feat/x'] };
  const dir = await withBranch(w, true);
  markMade(w.tracker, dir);
  git(w.repo, 'worktree', 'remove', dir);
  rmSync(join(w.ws, 'wt'), { recursive: true });
  assert.equal(beadMode(place(w), child), 'worktree');
  assert.equal(beadMode(place(w, 'gitbutler'), child), 'worktree');
  const butler = { ...child, id: 't-2' };
  assert.equal(beadMode(place(w), butler), 'gitbutler');
  const path = process.env.PATH;
  try {
    process.env.PATH = w.ws;
    assert.equal(beadMode({ ...place(w), butPath: undefined }, butler), 'worktree');
    assert.equal(beadMode({ ...place(w, 'gitbutler'), butPath: undefined }, butler), 'gitbutler', 'the default mode is as it was');
  } finally {
    process.env.PATH = path;
  }
});

test('a workspace with its own wt folder or repo has no worktree drift', async () => {
  const w = gitWorkspace();
  const wt = join(w.ws, 'wt');
  git(w.ws, 'init', '-q', wt);
  for (const n of ['src', 'docs']) mkdirSync(join(wt, n));
  const s = { beads: new Map(), ids: new Set<string>(), prefixes: ['t'] };
  assert.equal(await worktreeReport(place(w, 'gitbutler'), w.repo, s, { quiet: true }), '');
  assert.deepEqual(listRepos(w.ws), ['my app', 'wt']);
});

test('sweep looks for hand-made files inside ignored folders too, but not in the ones an install makes', async () => {
  const w = gitWorkspace();
  const dir = await withBranch(w, true);
  writeFileSync(join(w.repo, '.git', 'info', 'exclude'), 'config-local/\nnode_modules/\n');
  const deep = (root: string) => join(root, 'config-local', 'deep');
  mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'pkg', '.env.example'), 'x');
  mkdirSync(deep(dir), { recursive: true });
  writeFileSync(join(deep(dir), '.env'), 'KEY=1\n');
  assert.match((await kept(w)) ?? 'removed', /it has config-local\/deep\/.env, which git ignores/);
  mkdirSync(deep(w.repo), { recursive: true });
  writeFileSync(join(deep(w.repo), '.env'), 'KEY=1\n');
  git(w.ws, 'init', '-q', join(dir, 'node_modules', 'linked'));
  assert.match((await kept(w)) ?? 'removed', /a git repo in node_modules\/linked/, 'a repo counts anywhere');
  rmSync(join(dir, 'node_modules', 'linked'), { recursive: true });
  assert.equal((await swept(w)).removed.length, 1);
});

test('sweep writes down what it removed: the archive run has no one to tell', async () => {
  const w = gitWorkspace();
  const { dir } = await leftBehind(w);
  writeFileSync(join(w.repo, '.git', 'info', 'exclude'), 'notes.txt\n');
  writeFileSync(join(dir, 'notes.txt'), 'x');
  await swept(w);
  const lines = readFileSync(join(w.tracker, '.strand', 'worktrees-removed.log'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const { at, ...rest } = JSON.parse(lines[0]!);
  assert.ok(Date.parse(at) > 0);
  assert.deepEqual(rest, { dir, saved: 2, ignored: ['notes.txt'] });
});

test('a bead branch that the repo folder itself has checked out: the error says what to do', async () => {
  const w = gitWorkspace();
  git(w.repo, 'switch', '-q', '-c', 'feat/x');
  const dir = worktreeDir(w.ws, 't-1');
  await assert.rejects(ensureWorktree(w.repo, dir, ['feat/x'], never), /Branch feat\/x is checked out in the repo folder .*my app.*git switch main.*try again/);
  assert.equal(existsSync(dir), false);
  git(w.repo, 'switch', '-q', 'main');
  assert.equal(await ensureWorktree(w.repo, dir, ['feat/x'], never), true);
});

test('a deleted worktree that was on a branch with no commit is made again, and its reflog commits are saved', async () => {
  const w = gitWorkspace();
  const { dir, lost } = await leftBehind(w);
  git(dir, 'switch', '-q', '--orphan', 'feat/empty');
  rmSync(dir, { recursive: true });
  assert.equal(await ensureWorktree(w.repo, dir, ['feat/x'], never), true);
  assert.deepEqual(refsOf(w), lost);
});
