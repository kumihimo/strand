// Someone new, from the first run to the merge of a bead: worktree mode without a choice of their own (ADR 0056), with the real CLI and hook processes, real bd and git, a stand-in for
// claude, a local HTTP server for the forge, and no `but` anywhere on PATH (ADR 0043).
import { spawnSync } from 'node:child_process';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Beads } from '../src/core/bd.ts';
import { saveFirstRun } from '../src/core/settings.ts';
import { sessionsFor } from '../src/core/sessions.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { commitFile, git, gitWorkspace, type Workspace } from './fixtures/repo.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const STRAND = join(root, 'src', 'cli', 'strand.ts');
// The stand-in is a shell script and the PATH folder holds links.
const skip = process.platform === 'win32' ? 'POSIX only' : spawnSync('bd', ['--version'], { env: baseEnv() }).error ? 'bd is not installed' : false;

let w: Workspace;
let env: NodeJS.ProcessEnv;
let server: Server;
let id: string;
let dir: string;
let sid: string;
const pulls: { head: string; base: string; title: string }[] = [];

const strand = async (...args: string[]) => {
  const r = await runWith(process.execPath, [STRAND, ...args], { env, cwd: w.ws });
  assert.equal(r.code, 0, `strand ${args.join(' ')}: ${r.stderr}${r.stdout}`);
  return r.stdout.trim();
};
/** What the stand-in claude was started with: its folder, then its arguments. */
const started = () => readFileSync(join(w.ws, '..', 'claude.txt'), 'utf8').trim().split('\n');

async function hook(name: string, input: Record<string, unknown>): Promise<Record<string, any>> {
  const r = spawnSync(process.execPath, [join(root, 'src', 'hooks', `${name}.ts`)], { env, encoding: 'utf8', input: JSON.stringify({ session_id: sid, cwd: dir, ...input }) });
  assert.equal(r.stderr, '', name);
  return r.stdout ? JSON.parse(r.stdout) : {};
}
const bash = (command: string) => ({ tool_name: 'Bash', tool_input: { command } });
const denied = async (input: Record<string, unknown>) => (await hook('pre-tool-use', input)).hookSpecificOutput?.permissionDecisionReason as string | undefined;
/** A command as Claude runs it: the gate, the command, the tracker. */
async function claudeRuns(command: string): Promise<void> {
  assert.equal(await denied(bash(command)), undefined, command);
  const r = await runWith('sh', ['-c', command], { env, cwd: dir });
  assert.equal(r.code, 0, `${command}: ${r.stderr}`);
  await hook('post-tool-use', { ...bash(command), tool_response: { stdout: r.stdout } });
}

before(async () => {
  if (skip) return;
  w = gitWorkspace();
  const box = join(w.ws, '..');
  const bin = join(box, 'bin');
  mkdirSync(bin);
  for (const tool of ['git', 'bd', 'node', 'sh', 'env']) {
    const at = (process.env.PATH ?? '').split(delimiter).map((d) => join(d, tool)).find((p) => existsSync(p));
    symlinkSync(at ?? assert.fail(`no ${tool}`), join(bin, tool));
  }
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\n{ pwd; for a in "$@"; do echo "$a"; done; } > '${join(box, 'claude.txt')}'\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method !== 'POST') return res.end('[]');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const p = JSON.parse(body);
      pulls.push(p);
      res.end(JSON.stringify({ number: 9, state: 'open', merged: false, html_url: 'http://g/acme/app/pulls/9', head: { ref: p.head, sha: 'abc' } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const forge = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const cfg = join(box, 'cfg');
  env = {
    ...baseEnv(), PATH: bin, HOME: cfg, USERPROFILE: cfg, XDG_CONFIG_HOME: cfg, APPDATA: cfg, CLAUDE_CONFIG_DIR: join(cfg, '.claude'),
    STRAND_WORKSPACE: w.ws, STRAND_BRANCH_PREFIX: 'me', STRAND_GITEA_URL: forge, STRAND_GITEA_TOKEN: 'tok',
    GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid', BD_NON_INTERACTIVE: '1',
  };
  mkdirSync(cfg, { recursive: true });
  // As the app does at its first start, before it makes the tracker.
  assert.equal(saveFirstRun({ env }), true);
  git(w.tracker, 'init', '-q');
  const init = await runWith('bd', ['init', '--prefix', 't'], { cwd: w.tracker, env });
  assert.equal(init.code, 0, init.stderr);
  // The forge names the repo; git itself fetches from and pushes to the bare origin.
  git(w.repo, 'remote', 'set-url', 'origin', `${forge}/acme/app.git`);
  git(w.repo, 'remote', 'set-url', '--push', 'origin', w.origin);
  const epic = JSON.parse(await strand('new', 'Epic', '--type', 'epic', '--json')).id;
  id = JSON.parse(await strand('new', 'Add x', '--type', 'task', '--repo', 'my app', '--parent', epic, '--json',
    '--description', 'As a dev, I want x, so that y.', '--acceptance', '- [ ] x is there (check: true)')).id;
  dir = join(w.ws, 'wt', id);
});

after(() => server?.close());

test('AC2 strand work --specify makes the worktree and starts claude there, with no but on PATH', { skip }, async () => {
  assert.equal(spawnSync('but', ['--version'], { env }).error !== undefined, true, 'but is out of reach');
  await strand('work', id, '--specify');
  assert.equal(started()[0], dir);
  assert.equal(git(dir, 'rev-parse', 'HEAD'), git(w.repo, 'rev-parse', 'origin/main'));
  const [entry] = sessionsFor(w.tracker, id);
  assert.equal(entry!.cwd, dir);
  sid = entry!.sessionId;
  assert.equal(await strand('worktree', id), dir);
  assert.ok(existsSync(join(w.tracker, '.strand', 'worktrees', id)), 'the bead is a worktree bead from now on');
  const start = await hook('session-start', { source: 'startup' });
  assert.match(start.hookSpecificOutput.additionalContext, /Worktree: .*Branch: none yet.*git switch --no-track -c me\/<topic> origin\/main/s);
});

test('AC2 Build in the worktree: gate, branch label, commit, resume in the same folder, PR', { skip }, async () => {
  const beads = new Beads(w.tracker);
  await strand('approve', id);
  assert.match((await denied({ tool_name: 'Write', tool_input: { file_path: join(w.repo, 'x.txt') } })) ?? '', /works in its own git worktree/);
  assert.equal(await denied({ tool_name: 'Write', tool_input: { file_path: join(dir, 'x.txt') } }), undefined);
  await claudeRuns('git switch --no-track -c me/x origin/main');
  assert.ok((await beads.show(id)).labels.includes('branch:me/x'));
  writeFileSync(join(dir, 'x.txt'), 'x\n');
  assert.match((await denied(bash(`git add x.txt && git commit -m "x for ${id}"`))) ?? '', /names bead/);
  await claudeRuns('git add x.txt && git commit -q -m "Add x"');

  // The folder is lost: the resume makes it again where the transcript belongs, on the branch.
  rmSync(dir, { recursive: true });
  await strand('work', id, '--resume', sid);
  assert.deepEqual(started().slice(0, 3), [dir, '--resume', sid]);
  assert.equal(git(dir, 'symbolic-ref', '--short', 'HEAD'), 'me/x');

  await strand('pr', id, '--title', 'Add x', '--body', 'Adds x.');
  assert.equal(pulls[0]!.head, 'me/x');
  assert.equal(git(w.origin, 'log', '-1', '--format=%s', 'me/x'), 'Add x');
  assert.ok((await beads.show(id)).labels.includes('pr:acme/app#9'));
  assert.match(await strand('audit', 'my app'), /^Worktrees: no drift\.\n.*me\/x/);
});

test('AC2 the merge closes the bead, and strand archive removes the worktree once nothing holds it', { skip }, async () => {
  git(w.repo, 'pull', '-q', w.origin, 'main');
  commitFile(w.repo, 'x.txt', 'x\n', 'Add x (#9)');
  git(w.repo, 'push', '-q', w.origin, 'main');
  git(w.repo, 'fetch', '-q', w.origin, '+refs/heads/*:refs/remotes/origin/*');
  const start = await hook('session-start', { source: 'resume' });
  assert.match(start.systemMessage, new RegExp(`Closed bead ${id}: acme/app#9 merged`));
  assert.match(await strand('archive'), new RegExp(`kept worktree .*: session ${sid.slice(0, 8)} is live`));
  // /clear in the merged worktree: the next session has no bead, and its start runs the archive under it.
  await hook('stop-entry', {});
  await hook('session-end', { reason: 'clear' });
  assert.match(await strand('archive'), /kept worktree .* is live/);
  const next = '22222222-2222-4222-8222-222222222222';
  await hook('session-start', { source: 'clear', session_id: next });
  assert.equal(sessionsFor(w.tracker, id).some((e) => e.sessionId === next), false, 'it is in no index');
  // The session before the /clear counts for a minute more. That minute is over: the new one alone holds the folder.
  utimesSync(join(w.tracker, '.strand', 'worktrees', `${sid}@${id}`), 0, 0);
  assert.match(await strand('archive'), /kept worktree .*: session 22222222 is live/);
  await hook('session-end', { reason: 'exit', session_id: next });
  // The archive the hook started may get there first.
  await strand('archive');
  assert.equal(existsSync(dir), false);
  assert.equal(git(w.repo, 'worktree', 'list').split('\n').length, 1);
  const r = await runWith(process.execPath, [STRAND, 'worktree', id], { env, cwd: w.ws });
  assert.match(r.stderr, /is closed/);
});
