// The hooks for a bead in a git worktree (ADR 0043): real git, a bead list from memory.
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { patchBinding, readBinding, writeBinding, writeHandover } from '../src/core/binding.ts';
import type { ListedBead } from '../src/core/bd.ts';
import type { BranchMode } from '../src/core/config.ts';
import { markBegan, sessionsIn } from '../src/core/presence.ts';
import { entryFor, recordStart } from '../src/core/sessions.ts';
import type { Snapshot } from '../src/core/snapshot.ts';
import { ensureWorktree } from '../src/core/worktree-git.ts';
import { worktreeDir } from '../src/core/worktree.ts';
import type { HookDeps } from '../src/hooks/common.ts';
import { onPreToolUse } from '../src/hooks/gate.ts';
import { branchChange, commitMessage, commits, newBranch, headMove, pushedTo } from '../src/hooks/git-args.ts';
import { parseCalls } from '../src/hooks/parse.ts';
import { onUserPromptSubmit } from '../src/hooks/prompt.ts';
import { buildGateDeps, type TrackDeps } from '../src/hooks/runtime.ts';
import { onSessionEnd, onSessionStart } from '../src/hooks/session.ts';
import { onStop } from '../src/hooks/stop.ts';
import { onPostToolUse } from '../src/hooks/track.ts';
import { withRealpath } from './fixtures/realpath.ts';
import { commitFile, git, gitWorkspace, type Workspace } from './fixtures/repo.ts';

const SID = '11111111-1111-4111-8111-111111111111';
const NEXT = '22222222-2222-4222-8222-222222222222';
const APPROVED = 'plan approved 2026-01-01T00:00:00.000Z by plan';

const dirsOf = (line: string) => parseCalls(line).map((c) => `${c.args.join(' ')} @ ${c.dirs ? c.dirs.join(' > ') || '.' : '?'}`);

test('parseCalls says in which folder each command of a line runs', () => {
  const cases: [string, string[]][] = [
    ['git status', ['git status @ .']],
    ['cd /w/app && git commit -m x', ['git commit -m x @ /w/app']],
    ['cd app; cd "my dir"; git log', ['git log @ app > my dir']],
    ['git -C /w/app -C sub commit', ['git commit @ /w/app > sub']],
    ['cd a && git -C../b -c x.y=z commit; git log', ['git commit @ a > ../b', 'git log @ a']],
    ['(cd a && git add .) && git log', ['git add . @ a', 'git log @ .']],
    ['x=$(cd a; git log); git add .', ['git log @ a', 'git add . @ .']],
    ['cd a; bash -c "cd b; git log"; git add .', ['git log @ a > b', 'git add . @ a']],
    ['cd "$DIR" && git log; cd /w && git log', ['git log @ ?', 'git log @ /w']],
    ['cd - && git log', ['git log @ ?']],
    ['cd ~/x && git log', ['git log @ ?']],
    ['cd "C:\\Users\\RUNNER~1\\my app" && git log; git -C C:/PROGRA~1/x status', ['git log @ C:\\Users\\RUNNER~1\\my app', 'git status @ C:/PROGRA~1/x']],
    ['pushd a && git log && popd && git log', ['git log @ a', 'git log @ ?']],
    ['Set-Location -Path C:\\dev\\app; git log', ['git log @ C:\\dev\\app']],
    ['cd /d D:\\x && git log', ['git log @ D:\\x']],
    ['git --git-dir=/x/.git commit', ['git commit @ ?']],
    ['GIT_DIR=/x git commit; git log', ['git commit @ ?', 'git log @ .']],
    ['echo "$(cd a; git log)"; git add .', ['git log @ a', 'git add . @ .']],
  ];
  for (const [line, want] of cases) assert.deepEqual(dirsOf(line), want, line);
});

test('git-args reads what a git command does to branches, commits and the remote', () => {
  const a = (line: string) => parseCalls(line)[0]!.args;
  assert.deepEqual(newBranch(a('git switch -c me/x')), { name: 'me/x', start: undefined });
  assert.deepEqual(newBranch(a('git switch --no-track -c me/x origin/main')), { name: 'me/x', start: 'origin/main' });
  assert.deepEqual(newBranch(a('git switch --create=me/x HEAD~1')), { name: 'me/x', start: 'HEAD~1' });
  assert.deepEqual(newBranch(a('git checkout -qb me/x main')), { name: 'me/x', start: 'main' });
  assert.deepEqual(newBranch(a('git checkout -Bme/x')), { name: 'me/x', start: undefined });
  assert.equal(newBranch(a('git switch me/x')), undefined);
  assert.equal(newBranch(a('git checkout -- -b')), undefined);
  assert.deepEqual(headMove(a('git switch me/x')), { to: 'me/x', mayBeFile: false });
  assert.deepEqual(headMove(a('git checkout me/x')), { to: 'me/x', mayBeFile: true });
  assert.deepEqual(headMove(a('git switch -t origin/me/x')), { to: 'me/x', mayBeFile: false });
  for (const l of ['git switch -', 'git checkout --detach', 'git switch -d me/x']) assert.equal(headMove(a(l)), 'unknown', l);
  for (const l of ['git checkout -- a.txt', 'git checkout HEAD -- a.txt', 'git checkout main a.txt', 'git checkout', 'git switch -c me/x', 'git status']) assert.equal(headMove(a(l)), undefined, l);
  assert.deepEqual(branchChange(a('git branch me/x origin/main')), { make: 'me/x' });
  assert.deepEqual(branchChange(a('git branch -m me/x me/y')), { rename: 'me/y', from: 'me/x' });
  assert.deepEqual(branchChange(a('git branch -m me/y')), { rename: 'me/y', from: undefined });
  for (const l of ['git branch', 'git branch -a', 'git branch -D me/x', 'git branch --list me/*', 'git branch -vv']) assert.equal(branchChange(a(l)), undefined, l);
  assert.equal(commitMessage(a('git commit -am "one" --message=two -m"three"')), 'two\none\nthree');
  const to = (l: string) => pushedTo(a(l));
  assert.deepEqual(to('git push -u origin me/x'), { writes: ['me/x'], deletes: [], many: false });
  assert.deepEqual(to('git push origin +HEAD:refs/heads/main'), { writes: ['main'], deletes: [], many: false });
  assert.deepEqual(to('git push origin HEAD:heads/main'), { writes: ['main'], deletes: [], many: false });
  assert.deepEqual(to('git push origin :me/a me/b'), { writes: ['me/b'], deletes: ['me/a'], many: false });
  assert.deepEqual(to('git push --delete origin me/a refs/heads/me/b'), { writes: [], deletes: ['me/a', 'me/b'], many: false });
  assert.deepEqual(to('git push -fd origin me/a'), { writes: [], deletes: ['me/a'], many: false });
  assert.deepEqual(to('git push'), { writes: [], deletes: [], many: false });
  for (const l of ['--all origin', '--branches origin', '--mirror origin', 'origin refs/heads/*:refs/heads/*', 'origin :', 'origin +:']) assert.equal(to(`git push ${l}`).many, true, l);
  assert.equal(to('git push origin refs/tags/v1').many, false);
  assert.equal(commits(a('git rebase --continue')), false);
  assert.equal(commits(a('git merge origin/main')), true);
});

// --- a workspace with two beads in worktrees ------------------------------------------------------

let w: Workspace;
let own: string;
let other: string;

before(async () => {
  w = gitWorkspace();
  own = worktreeDir(w.ws, 't-a1b');
  other = worktreeDir(w.ws, 't-b2c');
  await ensureWorktree(w.repo, own, [], assert.fail);
  await ensureWorktree(w.repo, other, [], assert.fail);
});

function bead(id: string, over: Partial<ListedBead> = {}): ListedBead {
  return { id, title: `title ${id}`, status: 'in_progress', priority: 2, issue_type: 'task', labels: ['repo:my app'], dependencies: [], notes: APPROVED, ...over };
}

type Deps = TrackDeps & HookDeps & { calls: string[] };

function deps(beads: ListedBead[], branches: BranchMode = 'worktree'): Deps {
  const s: Snapshot = { beads: new Map(beads.map((b) => [b.id, b])), ids: new Set(beads.map((b) => b.id)), prefixes: ['t'] };
  const calls: string[] = [];
  const call = (name: string) => async (...args: unknown[]) => void calls.push([name, ...args].join(' '));
  const real = buildGateDeps({ STRAND_WORKSPACE: w.ws, XDG_CONFIG_HOME: join(w.ws, '..', 'cfg'), APPDATA: join(w.ws, '..', 'cfg'), HOME: w.ws, USERPROFILE: w.ws, STRAND_BRANCHES: branches, STRAND_BUT_PATH: process.execPath });
  return Object.assign(Object.create(real), {
    calls,
    tmpDirs: [],
    snapshot: async () => s,
    show: async (id: string) => s.beads.get(id),
    beads: { claim: call('claim'), addLabel: call('label'), removeLabel: call('unlabel'), addDep: call('dep'), note: call('note'), comment: call('comment'), close: call('close') },
    mergedByChangeId: async () => false,
    stackHeads: async () => assert.fail('asked but'),
    startArchive: () => {},
    now: () => new Date(),
  }) as Deps;
}

/** The same for another workspace than the shared one. */
function depsIn(at: Workspace, beads: ListedBead[], branches?: BranchMode): Deps {
  return Object.defineProperties(deps(beads, branches), { workspaceRoot: { value: at.ws }, trackerDir: { value: at.tracker } });
}

/** A workspace whose repo folder is a link to a folder elsewhere. */
function linkedAway(): { at: Workspace; away: string } {
  const at = gitWorkspace();
  const away = join(at.ws, '..', 'away');
  renameSync(at.repo, away);
  symlinkSync(away, at.repo);
  return { at, away: realpathSync(away) };
}

const bash = (command: string, cwd = own) => ({ session_id: SID, cwd, tool_name: 'Bash', tool_input: { command } });
const gate = async (d: Deps, command: string, cwd?: string) => (await onPreToolUse(bash(command, cwd), d)).deny;
const edit = async (d: Deps, file: string) => (await onPreToolUse({ session_id: SID, cwd: own, tool_name: 'Edit', tool_input: { file_path: file } }, d)).deny;
const bind = (id?: string) => writeBinding(w.tracker, SID, id ? { bead: id, approved: true } : {});

test('gate: a branch is made only in the own worktree, from the default branch or a bead branch, and named without a bead id', async () => {
  const d = deps([bead('t-a1b'), bead('t-b2c', { labels: ['repo:my app', 'branch:me/base'] })]);
  git(w.repo, 'branch', '-f', 'me/base', 'main');
  bind('t-a1b');
  for (const ok of [
    'git switch -c me/x',
    'git fetch origin && git switch --no-track -c me/x origin/main',
    'git checkout -b me/x origin/HEAD',
    'git switch -c me/x me/base',
    `git -C "${own}" switch -c me/x`,
    'git status', 'git branch -a', 'git worktree list',
    // Not said in plain words, and folders that are no project repo.
    'cd "$D" && git switch -c me/x',
    'cd /somewhere/else && git switch -c me/x && git commit -m x',
    `git -C "${w.tracker}" commit -m x`,
  ]) assert.equal(await gate(d, ok), undefined, ok);
  const refused: [string, RegExp][] = [
    ['git switch -c me/t-a1b', /contains bead id t-a1b/],
    ['cd "$D" && git switch -c me/t-a1b', /contains bead id/],
    ['git switch -c me/x feat/unknown', /Start the branch from origin\/main/],
    [`git -C "${w.repo}" switch -c me/x`, /works in its own git worktree/],
    [`cd "${other}" && git switch -c me/x`, /works in its own git worktree/],
    ['git branch me/x', /git switch --no-track -c me\/x origin\/main/],
    ['git branch -m me/y', /by its full name/],
    ['git worktree add ../x', /Strand makes and removes the worktrees/],
    ['but branch new me/x', /works in a git worktree, not in GitButler/],
    ['but commit --branch me/x -m x', /works in a git worktree, not in GitButler/],
  ];
  for (const [line, why] of refused) assert.match((await gate(d, line)) ?? 'allowed', why, line);
});

test('gate: one branch per bead, and none for a closed bead', async () => {
  git(w.repo, 'branch', '-f', 'me/open', 'main');
  git(own, 'switch', '-q', 'me/open');
  commitFile(own, 'open.txt', 'x');
  bind('t-a1b');
  const has = deps([bead('t-a1b', { labels: ['repo:my app', 'branch:me/open'] })]);
  assert.match((await gate(has, 'git switch -c me/second')) ?? '', /already has branch me\/open/);
  assert.match((await gate(deps([bead('t-a1b', { status: 'closed' })]), 'git switch -c me/x')) ?? '', /is closed/);
});

test('gate: commits land on the bead branch in the own worktree, with no bead id in the message', async () => {
  const labels = ['repo:my app', 'branch:me/open'];
  const d = deps([bead('t-a1b', { labels })]);
  bind('t-a1b');
  git(own, 'switch', '-q', 'me/open');
  for (const ok of ['git commit -m "what and why"', 'git add a.txt && git commit -m x', 'git merge origin/main', 'git rebase origin/main', `cd "${own}" && git commit -m x`]) {
    assert.equal(await gate(d, ok), undefined, ok);
    assert.equal(await gate(d, ok, join(own, '.')), undefined, ok);
  }
  assert.match((await gate(d, 'git commit -am "t-a1b: x"')) ?? '', /names bead t-a1b/);
  assert.match((await gate(d, 'git commit -m x', w.repo)) ?? '', /works in its own git worktree/);
  assert.match((await gate(d, `cd "${w.repo}"; git commit -m x`)) ?? '', /works in its own git worktree/);
  assert.match((await gate(d, 'git push origin HEAD:main')) ?? '', /changes only when a PR merges/);
  assert.equal(await gate(d, 'git push -u origin me/open'), undefined);

  git(own, 'switch', '-q', '--detach', 'origin/main');
  assert.match((await gate(d, 'git commit -m x')) ?? '', /the worktree is on no branch. Run git switch me\/open/);
  assert.equal(await gate(d, 'git switch me/open && git commit -m x'), undefined);
  const fresh = deps([bead('t-a1b')]);
  assert.match((await gate(fresh, 'git commit -m x')) ?? '', /has no branch yet/);
  assert.equal(await gate(fresh, 'git switch -c me/new && git commit -m x'), undefined);
  assert.equal(await gate(fresh, 'git rebase --abort'), undefined);
});

test('gate: after a move to another commit or branch, a commit in the same line is refused', async () => {
  bind('t-a1b');
  git(own, 'switch', '-q', 'me/open');
  const d = deps([bead('t-a1b', { labels: ['repo:my app', 'branch:me/open'] })]);
  git(w.repo, 'push', '-q', 'origin', 'main:refs/heads/remoteonly');
  for (const move of [
    'git switch --detach', 'git switch -d me/open', 'git switch -', 'git switch remoteonly', 'git switch -t origin/remoteonly',
    'git checkout origin/main', 'git checkout HEAD~1', 'git checkout -', 'git checkout --detach', 'git checkout me/open^0',
  ]) assert.match((await gate(d, `${move} && git commit -m x`)) ?? 'allowed', /run them as two commands/i, move);
  for (const l of ['git switch main', 'git checkout main --']) assert.match((await gate(d, `${l} && git commit -m x`)) ?? 'allowed', /whose branch is me\/open/, l);
  for (const ok of [
    'git checkout -- a.txt && git commit -m x', 'git checkout a.txt && git commit -m x', 'git checkout . && git commit -m x', 'git checkout HEAD -- a.txt && git commit -m x',
    'git checkout HEAD a.txt && git commit -m x', 'git checkout -p && git commit -m x', "git checkout '*.txt' && git commit -m x",
    'git switch --detach && git switch me/open && git commit -m x', 'git checkout me/open && git commit -m x', 'git switch --detach', 'git switch --detach && git status',
  ]) assert.equal(await gate(d, ok), undefined, ok);
});

test('gate: what a push may write, and what it may delete', async () => {
  bind('t-a1b');
  const d = deps([bead('t-a1b', { labels: ['repo:my app', 'branch:me/open'] })]);
  for (const l of ['HEAD:heads/main', 'main', ':main', '--delete main']) assert.match((await gate(d, `git push origin ${l}`)) ?? 'allowed', /changes only when a PR merges/, l);
  for (const l of ['origin refs/heads/*:refs/heads/*', '--all origin', '--mirror origin']) assert.match((await gate(d, `git push ${l}`)) ?? 'allowed', /more than the bead's branch/, l);
  assert.match((await gate(d, 'git push origin HEAD:me/t-a1b')) ?? 'allowed', /contains bead id/);
  for (const l of ['--delete me/t-a1b', ':me/t-a1b', 'me/open']) assert.equal(await gate(d, `git push origin ${l}`), undefined, l);
});

test('gate: the message of a merge is read, and -am in GitButler mode too', async () => {
  bind('t-a1b');
  git(own, 'switch', '-q', 'me/open');
  const d = deps([bead('t-a1b', { labels: ['repo:my app', 'branch:me/open'] })]);
  assert.match((await gate(d, 'git merge --no-ff -m "for t-a1b" origin/main')) ?? 'allowed', /names bead t-a1b/);
  assert.equal(await gate(d, 'git merge --no-ff -m "what and why" origin/main'), undefined);
  bind('t-c3d');
  const butler = deps([bead('t-c3d', { labels: ['repo:my app', 'branch:me/but'] })], 'gitbutler');
  assert.match((await gate(butler, 'git commit -am "for t-c3d"', w.repo)) ?? 'allowed', /names bead t-c3d/);
});

test('gate: another repo of the workspace takes plain git, with the name, message and default-branch rules', async () => {
  const docs = join(w.ws, 'docs');
  git(w.ws, 'clone', '-q', w.origin, docs);
  bind('t-a1b');
  const d = deps([bead('t-a1b', { labels: ['repo:my app', 'context:docs', 'branch:me/open'] })]);
  assert.match((await gate(d, 'git commit -m x', docs)) ?? 'allowed', /is on main/);
  assert.match((await gate(d, 'git switch --detach && git commit -m x', docs)) ?? 'allowed', /run them as two commands/i);
  assert.equal(await gate(d, 'git switch -c me/docs && git commit -m x', docs), undefined);
  assert.equal(await gate(d, 'cd ../../docs && git checkout -b me/docs origin/main && git commit -m x'), undefined);
  assert.match((await gate(d, `git -C "${docs}" switch -c me/docs && git commit -m x`, w.repo)) ?? 'allowed', /works in its own git worktree/, 'a switch there says nothing of the repo folder');
  git(docs, 'switch', '-q', '-c', 'me/docs');
  for (const ok of ['git commit -m x', 'git merge origin/main', 'git push -u origin me/docs', 'git branch me/two', 'git branch -m me/three']) assert.equal(await gate(d, ok, docs), undefined, ok);
  assert.equal(await gate(d, 'git -C ../../docs commit -m x'), undefined);
  assert.match((await gate(d, 'git switch main && git commit -m x', docs)) ?? 'allowed', /is on main/);
  const refused: [string, RegExp][] = [
    ['git commit -m "for t-a1b"', /names bead/],
    ['git switch -c me/t-a1b', /contains bead id/],
    ['git push origin HEAD:main', /changes only when a PR merges/],
    ['git push --all origin', /more than/],
    ['git worktree add ../q', /Strand makes and removes the worktrees/],
  ];
  for (const [line, why] of refused) assert.match((await gate(d, line, docs)) ?? 'allowed', why, line);
  // Still closed: the bead's repo folder, also through a worktree of it made by hand, and the other beads' worktrees.
  const hand = join(w.ws, 'hand');
  git(w.repo, 'worktree', 'add', '-q', '--detach', hand);
  for (const dir of [w.repo, hand, other]) assert.match((await gate(d, 'git commit -m x', dir)) ?? 'allowed', /works in its own git worktree/, dir);
});

test('gate: a repo with no origin has no PR, so its default branch takes commits', async () => {
  const local = join(w.ws, 'local-docs');
  git(w.ws, 'init', '-q', '-b', 'main', local);
  git(local, 'config', 'user.name', 'T');
  git(local, 'config', 'user.email', 't@example.invalid');
  commitFile(local, 'a.md', 'a');
  bind('t-a1b');
  const d = deps([bead('t-a1b', { labels: ['repo:my app', 'branch:me/open'] })]);
  for (const ok of ['git commit -m x', 'git switch --detach && git commit -m x', 'git push backup main']) assert.equal(await gate(d, ok, local), undefined, ok);
  assert.match((await gate(d, 'git commit -m "for t-a1b"', local)) ?? 'allowed', /names bead/);
});

test('gate: git checkout of a file that is deleted from disk is no move', async () => {
  bind('t-a1b');
  git(own, 'switch', '-q', 'me/open');
  const d = deps([bead('t-a1b', { labels: ['repo:my app', 'branch:me/open'] })]);
  rmSync(join(own, 'a.txt'));
  assert.equal(await gate(d, 'git checkout a.txt && git commit -m x'), undefined);
  assert.match((await gate(d, 'git checkout gone.txt && git commit -m x')) ?? 'allowed', /two commands/);
  git(own, 'checkout', '-q', '--', 'a.txt');
});

const WIN = process.platform === 'win32';

test('gate: one folder written in two ways is one folder', { skip: WIN }, async () => {
  const docs = join(w.ws, 'docs-two');
  git(w.ws, 'clone', '-q', w.origin, docs);
  git(docs, 'switch', '-q', '-c', 'me/docs');
  const link = join(w.ws, '..', 'by-link');
  symlinkSync(w.ws, link);
  bind('t-a1b');
  const d = deps([bead('t-a1b', { labels: ['repo:my app', 'context:docs-two', 'branch:me/open'] })]);
  assert.equal(await gate(d, 'git commit -m x', docs), undefined);
  assert.match((await gate(d, `cd "${docs}" && git switch main && cd "${join(link, 'docs-two')}" && git commit -m x`)) ?? 'allowed', /is on main/);
});

test('gate: a repo folder that is a link to a place outside the workspace is still the repo folder', { skip: WIN }, async () => {
  const { at: w2, away } = linkedAway();
  const dir = worktreeDir(w2.ws, 't-a1b');
  await ensureWorktree(w2.repo, dir, [], assert.fail);
  writeBinding(w2.tracker, SID, { bead: 't-a1b', approved: true });
  const d = depsIn(w2, [bead('t-a1b')]);
  for (const at of [w2.repo, away]) {
    assert.match((await gate(d, 'git commit -m x', at)) ?? 'allowed', /works in its own git worktree/, at);
    assert.match((await edit(d, join(at, 'a.txt'))) ?? 'allowed', /works in its own git worktree/, at);
  }
  assert.equal(await edit(d, join(dir, 'a.txt')), undefined);
  // Its merged beads close from the worktree too, whose repo git knows by the other name.
  commitFile(w2.repo, 'merged.txt', 'm', 'merged (#7)');
  git(w2.repo, 'push', '-q', 'origin', 'main');
  const pr = `pr:${w2.origin.replace(/\.git$/, '').split('/').slice(-2).join('/')}#7`;
  const s = depsIn(w2, [bead('t-b2c', { labels: ['repo:my app', pr] })]);
  await onSessionStart({ session_id: NEXT, source: 'startup', cwd: dir }, s, {}, { budgetMs: 20_000 });
  assert.deepEqual(s.calls.filter((c) => c.startsWith('close')).map((c) => c.split(' ')[1]), ['t-b2c']);
});

test('gate: such a repo folder is closed before the bead has a worktree too, and to a session with no bead', { skip: WIN }, async () => {
  const { at, away } = linkedAway();
  const d = depsIn(at, [bead('t-a1b')]);
  const bindIn = (id?: string) => writeBinding(at.tracker, SID, id ? { bead: id, approved: true } : { none: true });
  markBegan(at.tracker, 't-a1b', 'worktree');
  bindIn('t-a1b');
  for (const dir of [at.repo, away]) {
    assert.match((await gate(d, 'git commit -m x', dir)) ?? 'allowed', /Run strand worktree t-a1b/, dir);
    assert.match((await edit(d, join(dir, 'new.txt'))) ?? 'allowed', /Run strand worktree t-a1b/, dir);
  }
  const outside = join(at.ws, '..', 'outside');
  mkdirSync(outside);
  assert.equal(await gate(d, 'git commit -m x', outside), undefined);
  assert.equal(await edit(d, join(outside, 'x')), undefined);
  bindIn();
  assert.match((await gate(d, 'git commit -m x', at.repo)) ?? 'allowed', /this session has no bead/);
  assert.match((await gate(d, 'git switch -c me/x', at.repo)) ?? 'allowed', /this session has none/);
  // GitButler mode refuses nothing here, as before.
  const butler = depsIn(at, [bead('t-a1b')], 'gitbutler');
  assert.equal(await gate(butler, 'git commit -m x', at.repo), undefined);
  markBegan(at.tracker, 't-a1b', 'gitbutler');
  bindIn('t-a1b');
  for (const dir of [at.repo, away]) {
    assert.equal(await gate(butler, 'git commit -m x', dir), undefined);
    assert.equal(await edit(butler, join(dir, 'new.txt')), undefined);
  }
});

test('gate: the free folders are looked up only for an edit that would be refused, and each once', { skip: WIN }, async () => {
  const temps = ['/net/one', '/net/two'];
  const run = (d: Deps) => withRealpath((p, real) => real(p), async () => void (await edit(d, join(w.ws, 'notes.md'))));
  const d = (branches: BranchMode) => Object.assign(deps([bead('t-a1b')], branches), { tmpDirs: temps, home: '/net/home' });
  bind('t-a1b');
  for (const mode of ['worktree', 'gitbutler'] as const) assert.deepEqual((await run(d(mode))).filter((p) => p.startsWith('/net')), [], mode);
  bind();
  const asked = await run(d('worktree'));
  // `/tmp/...` is free by its text, and nothing is looked up then.
  assert.deepEqual(join(w.ws).startsWith('/tmp/') ? asked : [], []);
  const other = await withRealpath((p, real) => real(p), async () => assert.match((await edit(d('worktree'), '/srv/none/a.txt')) ?? 'allowed', /No bead/));
  for (const p of [...temps, '/net/home/.claude', '/srv/none/a.txt']) assert.equal(other.filter((x) => x === p).length, 1, p);
});

test('gate: a temp folder that is a root or no absolute path frees nothing', async () => {
  bind();
  const real = WIN ? [] : ['/proc/self/root'].filter((p) => process.platform === 'linux' && realpathSync(p) === '/');
  for (const t of ['/', '.', '', 'tmp', '..', 'C:\\', 'c:/', 'C:', ...real]) {
    const d = Object.assign(deps([]), { tmpDirs: [t] });
    for (const f of ['/srv/none/a.txt', 'C:\\srv\\a.txt', 'tmp/a.txt', './a.txt']) assert.match((await edit(d, f)) ?? 'allowed', /No bead is bound/, `${t} ${f}`);
  }
});

test('SessionStart looks a repo up once, only when its folder is a link, and not after its time is over', { skip: WIN }, async () => {
  const at = gitWorkspace();
  const names = Array.from({ length: 12 }, (_, i) => `r${i}`);
  for (const n of names) {
    mkdirSync(join(at.ws, '..', 'far', n), { recursive: true });
    symlinkSync(join(at.ws, '..', 'far', n), join(at.ws, n));
  }
  mkdirSync(join(at.ws, 'plain'));
  const beads = [...names, ...names, 'plain', 'gone'].map((n, i) => bead(`t-x${i}`, { labels: [`repo:${n}`, 'branch:me/none'] }));
  const asked = async (ms: number, budgetMs: number) => {
    const slow = (p: string, real: (p: string) => string) => {
      if (names.some((n) => p === join(at.ws, n))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
      return real(p);
    };
    const all = await withRealpath(slow, () => onSessionStart({ session_id: NEXT, source: 'startup', cwd: at.repo }, depsIn(at, beads), {}, { budgetMs }));
    return all.filter((p) => [...names, 'plain', 'gone'].some((n) => p === join(at.ws, n)));
  };
  writeBinding(at.tracker, NEXT, {});
  assert.deepEqual((await asked(0, 20_000)).sort(), names.map((n) => join(at.ws, n)).sort());
  assert.ok((await asked(60, 100)).length <= 3);
});

test('gate: the temp folder and ~/.claude are free to edit under each of their names', { skip: process.platform !== 'linux' }, async () => {
  const box = realpathSync(join(w.ws, '..'));
  for (const n of ['scratch', 'dotfiles']) mkdirSync(join(box, n), { recursive: true });
  symlinkSync(join(box, 'scratch'), join(box, 'SCRATC~1'));
  symlinkSync(join(box, 'dotfiles'), join(w.ws, '.claude')); // HOME is the workspace here
  bind();
  const d = Object.assign(deps([]), { tmpDirs: [join(box, 'SCRATC~1')] });
  // What starts with /tmp/ is always free. This is another way to write it, which that rule does not see.
  const named = (...parts: string[]) => join('/proc/self/root', box, ...parts);
  for (const f of [named('scratch', 'new.txt'), named('dotfiles', 'memory.md')]) assert.equal(await edit(d, f), undefined, f);
  for (const f of [named('other.txt'), named('scratch2', 'x')]) assert.match((await edit(d, f)) ?? 'allowed', /No bead is bound/, f);
});

test('gate: a session with no bead makes no branch or commit in the workspace when the setting is worktree', async () => {
  bind();
  const d = deps([]);
  assert.match((await gate(d, 'git commit -m x', w.repo)) ?? '', /this session has no bead/);
  assert.match((await gate(d, 'git switch -c me/x', w.repo)) ?? '', /this session has none/);
  assert.equal(await gate(d, 'git log', w.repo), undefined);
  // The default mode is as it was: plain git gets the name and message checks only.
  assert.equal(await gate(deps([], 'gitbutler'), 'git commit -m x', w.repo), undefined);
});

test('gate: edits only in the own worktree; without one, the denial says how to make it', async () => {
  bind('t-a1b');
  const d = deps([bead('t-a1b'), bead('t-c3d')]);
  assert.equal(await edit(d, join(own, 'src', 'new.ts')), undefined);
  assert.equal(await edit(d, join(w.ws, 'notes.md')), undefined);
  assert.match((await edit(d, join(w.repo, 'a.txt'))) ?? '', /works in its own git worktree, .*Edit the file there/);
  assert.match((await edit(d, join(other, 'a.txt'))) ?? '', /works in its own git worktree/);
  bind('t-c3d');
  assert.match((await edit(d, join(w.repo, 'a.txt'))) ?? '', /Run strand worktree t-c3d/);
});

test('gate: a bead begun in GitButler stays there when the setting changes, and one in a worktree too', async () => {
  const butler = bead('t-c3d', { labels: ['repo:my app', 'branch:me/but'] });
  bind('t-c3d');
  const d = deps([butler]);
  assert.equal(await edit(d, join(w.repo, 'a.txt')), undefined);
  assert.equal(await gate(d, 'but commit --branch me/but -m x a.txt', w.repo), undefined);
  bind('t-a1b');
  assert.match((await edit(deps([bead('t-a1b')], 'gitbutler'), join(w.repo, 'a.txt'))) ?? '', /works in its own git worktree/);
});

test('track: a branch made or renamed with git moves the label; a stack adds the dependency', async () => {
  bind('t-a1b');
  const parent = bead('t-b2c', { labels: ['repo:my app', 'branch:me/base'] });
  const d = deps([bead('t-a1b'), parent]);
  git(own, 'switch', '-q', '-c', 'me/stacked', 'me/base');
  await onPostToolUse(bash('git switch -c me/stacked me/base'), d);
  assert.deepEqual(d.calls.splice(0), ['label t-a1b branch:me/stacked', 'dep t-a1b t-b2c']);
  await onPostToolUse(bash('git switch -c me/failed'), d);
  await onPostToolUse(bash(`git -C "${w.repo}" switch -c me/stacked`), d);
  assert.deepEqual(d.calls, [], 'a branch that is not there, or not made in the worktree');
  git(own, 'branch', '-m', 'me/stacked', 'me/better');
  await onPostToolUse(bash('git branch -m me/stacked me/better'), deps([]));
  const r = deps([bead('t-a1b', { labels: ['branch:me/stacked'] })]);
  await onPostToolUse(bash('git branch -m me/stacked me/better'), r);
  assert.deepEqual(r.calls, ['label t-a1b branch:me/better', 'unlabel t-a1b branch:me/stacked']);
});

test('context: the start and each prompt say where to work and how to branch, commit and push', async () => {
  const start = async (b: ListedBead, sid = NEXT) => {
    writeBinding(w.tracker, sid, { bead: b.id });
    return onSessionStart({ session_id: sid, source: 'startup', cwd: own }, deps([b]), {});
  };
  const none = (await start(bead('t-a1b'))).additionalContext!;
  assert.ok(none.includes(`Worktree: ${own}.`), none);
  assert.match(none, /git switch --no-track -c <username>\/<topic> origin\/main/);
  assert.doesNotMatch(none, /\bbut (branch|commit)\b/);
  assert.equal((entryFor(w.tracker, NEXT) as { cwd?: string }).cwd, own);

  const d = deps([bead('t-a1b', { labels: ['repo:my app', 'branch:me/x'] })]);
  const p = (await onUserPromptSubmit({ session_id: NEXT, prompt: 'go on', cwd: own }, d, {})).additionalContext!;
  assert.match(p, /git commit -m "..." on branch me\/x/);
  assert.match(p, /git push -u origin me\/x/);
  assert.doesNotMatch(p, /\bbut (branch|commit)\b/);

  const missing = (await start(bead('t-c3d'))).additionalContext!;
  assert.match(missing, /Worktree: none yet. Run strand worktree t-c3d/);
});

test('/strand:work in the repo folder warns that the bead works in its worktree', async () => {
  const r = await onUserPromptSubmit({ session_id: SID, prompt: '/strand:work t-a1b', cwd: w.repo }, deps([bead('t-a1b')]), {});
  assert.ok(r.additionalContext!.startsWith(`Warning: this session's folder is ${w.repo}, but bead t-a1b belongs to ${own}`), r.additionalContext!);
});

test('/clear: the new session keeps the folder its predecessor began in', async () => {
  const [a, b] = ['33333333-3333-4333-8333-333333333333', '44444444-4444-4444-8444-444444444444'] as const;
  recordStart(w.tracker, { sessionId: a, beadId: 't-a1b', cwd: own });
  const sub = join(own, 'sub');
  mkdirSync(sub, { recursive: true });
  writeHandover(w.tracker, { cwd: sub, bead: 't-a1b', at: new Date().toISOString(), from: a });
  await onSessionStart({ session_id: b, source: 'clear', cwd: sub }, deps([bead('t-a1b')]), {});
  assert.equal(readBinding(w.tracker, b).bead, 't-a1b');
  assert.equal((entryFor(w.tracker, b) as { cwd?: string }).cwd, own);
});

test('/clear: the handover is found when the next session names the folder in another way', { skip: WIN }, async () => {
  const sid = '99999999-9999-4999-8999-999999999999';
  const link = join(w.ws, '..', 'own-link');
  symlinkSync(own, link);
  writeHandover(w.tracker, { cwd: own, bead: 't-a1b', at: new Date().toISOString() });
  await onSessionStart({ session_id: sid, source: 'clear', cwd: link }, deps([bead('t-a1b')]), {});
  assert.equal(readBinding(w.tracker, sid).bead, 't-a1b');
  assert.ok(sessionsIn(w.tracker, own).includes(sid), 'and the session is known to be in the worktree');
});

test('SessionStart in a worktree closes the merged beads of its repo, and reports drift without asking but', async () => {
  commitFile(w.repo, 'merged.txt', 'm', 'merged (#7)');
  git(w.repo, 'push', '-q', 'origin', 'main');
  // A URL, as every forge has: a Windows path with backslashes names no owner/repo.
  const url = `file://${WIN ? '/' : ''}${w.origin.replaceAll('\\', '/')}`;
  git(w.repo, 'remote', 'set-url', 'origin', url);
  const [owner, repo] = url.replace(/\.git$/, '').split('/').slice(-2);
  const d = deps([bead('t-b2c', { labels: ['repo:my app', `pr:${owner}/${repo}#7`] }), bead('t-z9z', { labels: ['repo:elsewhere', `pr:${owner}/${repo}#7`] })]);
  patchBinding(w.tracker, SID, { bead: undefined });
  const r = await onSessionStart({ session_id: SID, source: 'startup', cwd: own }, d, {}, { budgetMs: 20_000 });
  assert.deepEqual(d.calls.filter((c) => c.startsWith('close')).map((c) => c.split(' ')[1]), ['t-b2c']);
  assert.match(r.systemMessage ?? '', /Closed bead t-b2c/);
  assert.match(r.systemMessage ?? '', /Worktrees: 1 with drift[\s\S]*No bead has this id/);
});

test('an ordinary file named .git, or none, changes nothing', async () => {
  const odd = join(w.ws, 'odd');
  mkdirSync(odd);
  writeFileSync(join(odd, '.git'), 'not a link');
  bind('t-a1b');
  assert.equal(await gate(deps([bead('t-a1b')]), 'git log', odd), undefined);
});

test('a session in a worktree is known before the archive starts, bead or not, until it ends', async () => {
  const plain = '55555555-5555-4555-8555-555555555555';
  const second = '66666666-6666-4666-8666-666666666666';
  const d = deps([bead('t-a1b', { status: 'closed' })]);
  const seen: string[][] = [];
  d.startArchive = () => void seen.push(sessionsIn(w.tracker, own));
  const sub = join(own, 'deep');
  mkdirSync(sub, { recursive: true });
  await onSessionStart({ session_id: plain, source: 'startup', cwd: sub }, d, {});
  assert.ok(seen[0]!.includes(plain), 'the archive sees it');
  assert.equal(entryFor(w.tracker, plain), undefined, 'it has no bead');
  await onSessionStart({ session_id: second, source: 'startup', cwd: own }, d, {});
  await onSessionEnd({ session_id: plain, cwd: sub, reason: 'exit' }, d);
  assert.equal(sessionsIn(w.tracker, own).includes(plain), false);
  assert.equal(sessionsIn(w.tracker, own).includes(second), true, 'the other terminal still counts');
  await onSessionEnd({ session_id: second, cwd: own, reason: 'clear' }, d);
  assert.equal(sessionsIn(w.tracker, own).includes(second), true, 'until the session after the /clear is there');

  // A session that moves into a worktree later is seen by its next hook.
  for (const [i, hook] of [
    (sid: string) => onUserPromptSubmit({ session_id: sid, prompt: 'x', cwd: other }, d, {}),
    (sid: string) => onPostToolUse({ ...bash('ls', other), session_id: sid }, d),
    (sid: string) => onStop({ session_id: sid, cwd: other }, d),
  ].entries()) {
    const sid = `7777777${i}-7777-4777-8777-777777777777`;
    await hook(sid);
    assert.ok(sessionsIn(w.tracker, other).includes(sid), `hook ${i}`);
  }
});
