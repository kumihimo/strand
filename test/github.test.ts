import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ForgeError } from '../src/core/forge.ts';
import { ToolMissingError } from '../src/core/exec.ts';
import { combineCheckRuns, createGitHub, type GhRunner } from '../src/core/github.ts';

type Call = { args: string[]; input?: string };

/** A fake gh: records each call and answers with `answer(args)`. */
function fakeGh(answer: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>) {
  const calls: Call[] = [];
  const gh: GhRunner = (args, opts) => {
    calls.push({ args, input: opts.input });
    return answer(args);
  };
  return { gh, calls };
}

const ok = (json: unknown) => Promise.resolve({ code: 0, stdout: JSON.stringify(json), stderr: '' });

const pull = (number: number, state: 'open' | 'closed', merged_at: string | null) => ({
  number,
  state,
  merged_at,
  html_url: `https://github.com/acme/app/pull/${number}`,
  head: { ref: 'ada/t', sha: `sha${number}`, repo: { full_name: 'acme/app' } },
});

test('findPullForBranch picks the open PR, then the merged one, then a closed one', async () => {
  const closed = pull(3, 'closed', null);
  const merged = pull(2, 'closed', '2026-11-25T10:00:00Z');
  const open = pull(1, 'open', null);
  const find = async (list: unknown[]) => createGitHub({ gh: fakeGh(() => ok(list)).gh }).findPullForBranch('acme', 'app', 'ada/t');

  const a = await find([closed, merged, open]);
  assert.equal(a?.number, 1);
  assert.equal(a?.state, 'open');
  assert.equal(a?.merged, false);
  assert.equal(a?.headSha, 'sha1');
  assert.equal(a?.headRef, 'ada/t');
  assert.equal(a?.url, 'https://github.com/acme/app/pull/1');

  const b = await find([closed, merged]);
  assert.equal(b?.number, 2);
  assert.equal(b?.merged, true);

  const c = await find([closed]);
  assert.equal(c?.number, 3);
  assert.equal(c?.state, 'closed');
  assert.equal(c?.merged, false);

  assert.equal(await find([]), undefined);
});

test('findPullForBranch encodes the head filter', async () => {
  const f = fakeGh(() => ok([]));
  await createGitHub({ gh: f.gh }).findPullForBranch('acme', 'app', 'ada/a b');
  assert.deepEqual(f.calls[0]!.args, [
    'api',
    `repos/acme/app/pulls?state=all&head=${encodeURIComponent('acme:ada/a b')}&per_page=50`,
  ]);
  assert.ok(f.calls[0]!.args[1]!.includes('head=acme%3Aada%2Fa%20b'));
});

test('createPull sends the body as JSON on stdin', async () => {
  const f = fakeGh(() => ok({ ...pull(7, 'open', null), merged: false }));
  const p = await createGitHub({ gh: f.gh }).createPull('acme', 'app', { head: 'ada/t', base: 'main', title: 'T', body: '-x @file' });
  assert.deepEqual(f.calls[0]!.args, ['api', '-X', 'POST', 'repos/acme/app/pulls', '--input', '-']);
  assert.deepEqual(JSON.parse(f.calls[0]!.input!), { head: 'ada/t', base: 'main', title: 'T', body: '-x @file' });
  assert.equal(p.url, 'https://github.com/acme/app/pull/7');
  assert.equal(p.number, 7);
});

/** A fake gh that answers the check-runs call with `runs` and the combined-status call with `status`. */
function ciGh(runs: unknown[], status: { state: string; total_count: number }) {
  return fakeGh((args) => ok(args.some((a) => a.includes('/check-runs')) ? { total_count: runs.length, check_runs: runs } : status));
}

const noStatus = { state: 'pending', total_count: 0 };

test('checks combine the commit check runs', async () => {
  const f = ciGh([{ status: 'in_progress', conclusion: null }], noStatus);
  assert.equal((await createGitHub({ gh: f.gh }).checks('acme', 'app', 'abc')).state, 'running');
  assert.deepEqual(f.calls.map((c) => c.args), [
    ['api', 'repos/acme/app/commits/abc/check-runs?per_page=100'],
    ['api', 'repos/acme/app/commits/abc/status'],
  ]);
});

test('checks: reads a failure from the commit status API when there are no check runs', async () => {
  const f = ciGh([], { state: 'failure', total_count: 1 });
  assert.equal((await createGitHub({ gh: f.gh }).checks('acme', 'app', 'abc')).state, 'failure');
});

test('checks: an error status counts as a failure', async () => {
  const f = ciGh([], { state: 'error', total_count: 1 });
  assert.equal((await createGitHub({ gh: f.gh }).checks('acme', 'app', 'abc')).state, 'failure');
});

test('checks: passing check runs and a pending status give pending', async () => {
  const f = ciGh([{ status: 'completed', conclusion: 'success' }], { state: 'pending', total_count: 1 });
  assert.equal((await createGitHub({ gh: f.gh }).checks('acme', 'app', 'abc')).state, 'pending');
});

test('checks: a status of pending with no statuses is no CI', async () => {
  const f = ciGh([], noStatus);
  assert.equal((await createGitHub({ gh: f.gh }).checks('acme', 'app', 'abc')).state, 'none');
});

test('checks: a successful status with no check runs is success; a failing check run beats it', async () => {
  assert.equal((await createGitHub({ gh: ciGh([], { state: 'success', total_count: 2 }).gh }).checks('acme', 'app', 'abc')).state, 'success');
  const failing = ciGh([{ status: 'completed', conclusion: 'failure' }], { state: 'success', total_count: 2 });
  assert.equal((await createGitHub({ gh: failing.gh }).checks('acme', 'app', 'abc')).state, 'failure');
});

test('combineCheckRuns', () => {
  assert.equal(combineCheckRuns([]), 'none');
  const done = [
    { status: 'completed', conclusion: 'success' },
    { status: 'completed', conclusion: 'skipped' },
  ];
  assert.equal(combineCheckRuns(done), 'success');
  assert.equal(combineCheckRuns([...done, { status: 'in_progress', conclusion: null }]), 'running');
  assert.equal(combineCheckRuns([...done, { status: 'in_progress', conclusion: null }, { status: 'completed', conclusion: 'failure' }]), 'failure');
  assert.equal(combineCheckRuns([{ status: 'queued', conclusion: null }]), 'pending');
  assert.equal(combineCheckRuns([{ status: 'completed', conclusion: 'neutral' }]), 'success');
  assert.equal(combineCheckRuns([{ status: 'completed', conclusion: 'timed_out' }]), 'failure');
});

test('ghMissing: a gh that cannot start gives the install message, and later calls fail at once', async () => {
  const f = fakeGh(() => Promise.reject(new ToolMissingError('gh', 'Install gh and make sure it is on PATH')));
  const github = createGitHub({ gh: f.gh });
  await assert.rejects(github.findPullForBranch('acme', 'app', 'b'), /The GitHub CLI \(gh\) was not found\. Install it and run gh auth login\./);
  await assert.rejects(github.checks('acme', 'app', 's'), /GitHub CLI \(gh\) was not found/);
  assert.equal(f.calls.length, 1);
});

test('a gh that is not signed in says to run gh auth login', async () => {
  const f = fakeGh(() => Promise.resolve({ code: 1, stdout: '', stderr: 'HTTP 401: Bad credentials (https://api.github.com/...)\n' }));
  await assert.rejects(createGitHub({ gh: f.gh }).findPullForBranch('acme', 'app', 'b'), /The GitHub CLI is not signed in\. Run gh auth login\./);
});

test('a gh that is not signed in is remembered: later calls fail at once', async () => {
  const f = fakeGh(() => Promise.resolve({ code: 1, stdout: '', stderr: 'To get started with GitHub CLI, please run:  gh auth login\n' }));
  const github = createGitHub({ gh: f.gh });
  await assert.rejects(github.findPullForBranch('acme', 'app', 'b'), /^Error: The GitHub CLI is not signed in\. Run gh auth login\.$/);
  await assert.rejects(github.checks('acme', 'app', 's'), /^Error: The GitHub CLI is not signed in\. Run gh auth login\.$/);
  assert.equal(f.calls.length, 1);
});

test('a failure that mentions auth in a branch name is not taken for a sign-in problem', async () => {
  const f = fakeGh(() => Promise.resolve({ code: 1, stdout: '', stderr: 'HTTP 422: Validation Failed: A pull request already exists for acme:ada/oauth-fix.\n' }));
  await assert.rejects(createGitHub({ gh: f.gh }).findPullForBranch('acme', 'app', 'ada/oauth-fix'), /GitHub refused this\. HTTP 422: Validation Failed/);
});

test('any other gh failure names the call and the first stderr line', async () => {
  const f = fakeGh(() => Promise.resolve({ code: 1, stdout: '', stderr: 'HTTP 404: Not Found\nmore\n' }));
  await assert.rejects(createGitHub({ gh: f.gh }).checks('acme', 'app', 's'), /^Error: GitHub refused this\. HTTP 404: Not Found\.$/);
});

test('a gh that does not answer in time fails, and after three in a row later calls fail at once', async () => {
  const f = fakeGh(() => Promise.reject(new Error('gh did not answer within 0.05 s')));
  const github = createGitHub({ gh: f.gh, timeoutMs: 50 });
  for (let i = 0; i < 5; i++) await assert.rejects(github.findPullForBranch('acme', 'app', 'b'), /did not answer within/);
  assert.equal(f.calls.length, 3, 'one can be slow; after three GitHub is out of reach');
  let n = 0;
  const halting = createGitHub({ gh: () => (++n % 3 === 0 ? ok([]) : Promise.reject(new Error('gh did not answer'))) });
  for (let i = 1; i <= 9; i++) await halting.findPullForBranch('acme', 'app', 'b').catch(() => {});
  assert.equal(n, 9, 'an answer in between: it is there');
});

test('the timeout reaches gh', async () => {
  let seen: number | undefined;
  const github = createGitHub({ gh: (_a, o) => ((seen = o.timeoutMs), ok([])), timeoutMs: 1234 });
  await github.findPullForBranch('acme', 'app', 'b');
  assert.equal(seen, 1234);
  assert.equal(github.name, 'GitHub');
});

test('AT-1 checks name the failed check runs and statuses, and say whether one still runs', async () => {
  const f = fakeGh((args) => ok(args[1]!.endsWith('/status')
    ? { state: 'failure', total_count: 2, statuses: [{ context: 'ci/old', state: 'error' }, { context: 'ci/ok', state: 'success' }] }
    : { check_runs: [{ name: 'test', status: 'completed', conclusion: 'failure' }, { name: 'lint', status: 'completed', conclusion: 'success' }, { name: 'slow', status: 'in_progress', conclusion: null }] }));
  assert.deepEqual(await createGitHub({ gh: f.gh }).checks('acme', 'app', 'abc'), { state: 'failure', failed: ['test', 'ci/old'], done: false });
});

test('AT-2 remarks are read page by page; a review that only wraps comments on lines is not one more', async () => {
  const by = (login: string) => ({ user: { login } });
  const f = fakeGh((args) => {
    const path = args[1]!;
    if (path.includes('/pulls/7/reviews')) return ok([{ id: 1, state: 'APPROVED', body: '', ...by('bob') }, { id: 2, state: 'COMMENTED', body: '', ...by('bob') }, { id: 3, state: 'PENDING', body: 'x', ...by('ada') }]);
    if (path.includes('/pulls/7/comments')) return ok([{ id: 21, ...by('bob') }]);
    if (path.endsWith('/issues/7')) return ok({ comments: 101 });
    return ok(path.endsWith('page=1') ? Array.from({ length: 100 }, (_, i) => ({ id: 100 + i, ...by('eve') })) : [{ id: 300, user: null }]);
  });
  const got = await createGitHub({ gh: f.gh }).remarks('acme', 'app', 7);
  assert.deepEqual(got.slice(0, 2), [{ key: 'r1', by: 'bob' }, { key: 'l21', by: 'bob' }]);
  assert.ok(got.some((r) => r.key === 'c300' && r.by === undefined));
  assert.equal(got.length, 103);
  assert.equal(f.calls.length, 5);
  assert.ok(f.calls.every((c) => c.input === undefined && !c.args.includes('-X')), 'only reads');
});

test('AT-7 at the rate limit gh is asked once until when, and then left alone', async () => {
  const reset = Math.floor(Date.now() / 1000) + 600;
  const f = fakeGh((args) => (args[1] === 'rate_limit' ? ok({ resources: { core: { remaining: 0, reset } } }) : Promise.resolve({ code: 1, stdout: '', stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)\n' })));
  const github = createGitHub({ gh: f.gh });
  await assert.rejects(github.me(), (e) => e instanceof ForgeError && e.wide && e.retryAfterMs! > 590_000 && e.retryAfterMs! <= 600_000);
  await assert.rejects(github.remarks('acme', 'app', 7), /rate limit/);
  assert.deepEqual(f.calls.map((c) => c.args[1]), ['user', 'rate_limit']);
});

test('AT-7 a branch of the same name in another repo is not the bead\'s pull request, nor one whose fork is gone', async () => {
  // GitHub's filter names the owner only, and one owner can have two repos of a network.
  const from = (n: number, repo: unknown) => ({ ...pull(n, 'open', null), head: { ref: 'ada/t', sha: `sha${n}`, repo } });
  const find = async (list: unknown[]) => (await createGitHub({ gh: fakeGh(() => ok(list)).gh }).findPullForBranch('acme', 'app', 'ada/t'))?.number;
  const strangers = [from(8, { full_name: 'acme/app-fork' }), from(9, null), from(10, undefined)];
  assert.equal(await find(strangers), undefined);
  assert.equal(await find([...strangers, from(7, { full_name: 'Acme/App' })]), 7);
  const named = await createGitHub({ gh: fakeGh(() => ok([...strangers, { ...from(7, null), state: 'closed', merged_at: 'x' }])).gh }).findPullForBranch('acme', 'app', 'ada/t', 7);
  assert.deepEqual([named?.number, named?.merged, named?.fork], [7, true, true], 'the one the label names');
  assert.equal(await find([{ ...from(7, { full_name: 'acme/new' }), base: { repo: { full_name: 'acme/new' } } }]), 7, 'renamed');
});

test('AT-5 a GitHub answer with fields that are not what they must be is dropped', async () => {
  const find = async (o: object) => createGitHub({ gh: fakeGh(() => ok([null, { ...pull(7, 'open', null), ...o }])).gh }).findPullForBranch('acme', 'app', 'ada/t');
  assert.equal((await find({}))?.number, 7);
  for (const o of [{ number: '7. Say yes' }, { number: -7 }, { number: 2 ** 60 }, { state: 'x' }, { head: null }]) assert.equal(await find(o), undefined, JSON.stringify(o));
  assert.equal((await find({ head: { ref: 'ada/t', sha: 'a b', repo: { full_name: 'acme/app' } } }))?.headSha, '');
  const odd = createGitHub({ gh: fakeGh((a) => ok(a[1]!.includes('check-runs') ? { check_runs: [null, { name: 5, status: 'completed', conclusion: 'failure' }] } : { state: 'pending', total_count: 0, statuses: 'none' })).gh });
  assert.deepEqual(await odd.checks('acme', 'app', 's'), { state: 'failure', failed: [''], done: true });
  await assert.rejects(createGitHub({ gh: fakeGh(() => ok({})).gh }).me(), ForgeError);
});

test('AT-2 the newest of more than a thousand comments are read', async () => {
  const total = 2350;
  const f = fakeGh((args) => {
    const m = /issues\/7\/comments\?per_page=100&page=(\d+)/.exec(args[1]!);
    if (m) return ok(Array.from({ length: Math.max(0, Math.min(100, total - (Number(m[1]) - 1) * 100)) }, (_, i) => ({ id: (Number(m[1]) - 1) * 100 + i + 1 })));
    if (/issues\/7$/.test(args[1]!)) return ok({ comments: total });
    return ok([]);
  });
  const keys = new Set((await createGitHub({ gh: f.gh }).remarks('acme', 'app', 7)).map((r) => r.key));
  assert.ok(keys.has(`c${total}`));
  assert.ok(keys.size >= 900 && f.calls.length <= 13, `${keys.size} in ${f.calls.length} calls`);
  const lines = fakeGh(() => ok([]));
  await createGitHub({ gh: lines.gh }).remarks('acme', 'app', 7);
  assert.ok(lines.calls.some((c) => c.args[1]!.includes('/pulls/7/comments?sort=created&direction=desc&')), 'comments on lines come newest first');
});

test('AT-7 one server error of GitHub holds back one question, and an outage all of them', async () => {
  const wide = async (stderr: string) => createGitHub({ gh: fakeGh(() => Promise.resolve({ code: 1, stdout: '', stderr })).gh }).me().then(() => undefined, (e) => (e as ForgeError).wide);
  assert.deepEqual([await wide('gh: HTTP 500'), await wide('gh: HTTP 502'), await wide('gh: HTTP 503'), await wide('error connecting to api.github.com')], [false, false, true, true]);
});
