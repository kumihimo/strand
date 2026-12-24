import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ForgeError, retryAfter } from '../src/core/forge.ts';
import { createGitea, parseRemote } from '../src/core/gitea.ts';
import { combineCheckRuns } from '../src/core/github.ts';

type Seen = { method?: string; url?: string; auth?: string; body: string };
let server: Server | undefined;

async function stub(handler: (req: Seen) => { status?: number; json: unknown; delayMs?: number }, timeoutMs?: number) {
  const seen: Seen[] = [];
  server = createServer((req: IncomingMessage, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const s = { method: req.method, url: req.url, auth: req.headers.authorization, body };
      seen.push(s);
      const r = handler(s);
      const send = () => {
        res.writeHead(r.status ?? 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(r.json));
      };
      if (r.delayMs) setTimeout(send, r.delayMs).unref();
      else send();
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, gitea: createGitea({ baseUrl: baseUrl + '/', token: 'T', timeoutMs }) };
}

afterEach(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise((r) => server!.close(r));
  }
  server = undefined;
});

const pr = (n: number, ref: string, extra = {}) => ({
  number: n, state: 'open', merged: false, html_url: `http://x/pulls/${n}`, head: { ref, sha: `sha${n}`, repo: { full_name: 'o/r' } }, ...extra,
});

test('findPullForBranch matches head.ref and sends auth', async () => {
  const { seen, gitea } = await stub((r) => ({
    json: r.url!.includes('state=open') ? [pr(1, 'a')] : [pr(1, 'a'), pr(2, 'b', { state: 'closed', merged: true })],
  }));
  const p = await gitea.findPullForBranch('o', 'r', 'b');
  assert.deepEqual(p, { number: 2, state: 'closed', merged: true, headSha: 'sha2', headRef: 'b', url: 'http://x/pulls/2' });
  assert.equal(seen[0].method, 'GET');
  assert.equal(seen[0].url, '/api/v1/repos/o/r/pulls?state=open&limit=50&page=1');
  assert.equal(seen[1].url, '/api/v1/repos/o/r/pulls?state=all&limit=50&page=1');
  assert.equal(seen[0].auth, 'token T');
});

test('findPullForBranch finds a merged PR whose branch was deleted, by its head label', async () => {
  // Gitea, once a merged PR's branch is deleted: head.ref becomes the PR's own ref, head.label keeps the branch.
  const gone = (n: number, label: string) => pr(n, `refs/pull/${n}/head`, { state: 'closed', merged: true, head: { ref: `refs/pull/${n}/head`, label, sha: `sha${n}`, repo: { full_name: 'o/r' } } });
  const { gitea } = await stub((r) => ({
    json: r.url!.includes('state=open') ? [] : [gone(170, 'kmg/other'), gone(169, 'kmg/b')],
  }));
  const p = await gitea.findPullForBranch('o', 'r', 'kmg/b');
  assert.deepEqual(p, { number: 169, state: 'closed', merged: true, headSha: 'sha169', headRef: 'kmg/b', url: 'http://x/pulls/169' });
  assert.equal(await gitea.findPullForBranch('o', 'r', 'refs/pull/170/head'), undefined);
});

test('findPullForBranch returns an open PR without paging closed history', async () => {
  const { seen, gitea } = await stub((r) => ({
    json: r.url!.includes('state=open') ? [pr(8, 'b')] : [pr(3, 'b', { state: 'closed' }), pr(8, 'b')],
  }));
  assert.equal((await gitea.findPullForBranch('o', 'r', 'b'))?.number, 8);
  assert.equal(seen.length, 1);
});

test('findPullForBranch prefers a merged PR over a closed one, whatever the order', async () => {
  const { gitea } = await stub((r) => ({
    json: r.url!.includes('state=open') ? [] : [pr(5, 'b', { state: 'closed' }), pr(4, 'b', { state: 'closed', merged: true })],
  }));
  assert.equal((await gitea.findPullForBranch('o', 'r', 'b'))?.number, 4);
});

test('findPullForBranch paginates and returns undefined when absent', async () => {
  const page1 = Array.from({ length: 50 }, (_, i) => pr(i + 1, `x${i}`, { state: 'closed' }));
  const { seen, gitea } = await stub((r) => ({
    json: r.url!.includes('state=open') ? [] : r.url!.includes('page=1') ? page1 : [pr(99, 'want', { state: 'closed' })],
  }));
  assert.equal((await gitea.findPullForBranch('o', 'r', 'want'))?.number, 99);
  assert.equal(seen.length, 3);
  assert.match(seen[2].url!, /state=all.*page=2/);
  assert.equal(await gitea.findPullForBranch('o', 'r', 'nope'), undefined);
});

test('a Gitea that does not answer times out', async () => {
  const { gitea } = await stub(() => ({ json: [], delayMs: 5000 }), 100);
  const t0 = Date.now();
  await assert.rejects(gitea.findPullForBranch('o', 'r', 'b'), /did not answer within 0\.1 s/);
  assert.ok(Date.now() - t0 < 2000);
  // One question can be slow. After three with no answer the host is out of reach, and the same client fails at once.
  const wide = async () => gitea.checks('o', 'r', 'S').then(() => undefined, (e) => (e as ForgeError).wide);
  assert.deepEqual([await wide(), await wide()], [false, true]);
  const t1 = Date.now();
  await assert.rejects(gitea.checks('o', 'r', 'S'), /did not answer/);
  assert.ok(Date.now() - t1 < 50);
});

const runs = (...r: object[]) => ({ json: { workflow_runs: r, total_count: r.length } });

test('checks combine the latest run of each workflow', async () => {
  const cases: [object[], string][] = [
    [[], 'none'],
    [[{ id: 1, status: 'completed', conclusion: 'success' }], 'success'],
    [[{ id: 1, status: 'completed', conclusion: 'failure' }], 'failure'],
    [[{ id: 1, status: 'completed', conclusion: 'cancelled' }], 'failure'],
    [[{ id: 1, status: 'in_progress', conclusion: '' }], 'running'],
    [[{ id: 1, status: 'queued' }], 'pending'],
    [[{ id: 1, status: 'waiting' }], 'pending'],
    [[{ id: 5, status: 'completed', conclusion: 'success' }, { id: 9, status: 'completed', conclusion: 'failure' }, { id: 3, status: 'queued' }], 'failure'],
    // Two workflows: lint failed earlier, test passed later -> still failure.
    [[{ id: 1, path: 'lint.yml@refs/heads/b', status: 'completed', conclusion: 'failure' },
      { id: 2, path: 'test.yml@refs/heads/b', status: 'completed', conclusion: 'success' }], 'failure'],
    // Same workflow re-run: the newer success replaces the older failure.
    [[{ id: 1, path: 'test.yml@refs/heads/b', status: 'completed', conclusion: 'failure' },
      { id: 2, path: 'test.yml@refs/pull/3/head', status: 'completed', conclusion: 'success' }], 'success'],
    [[{ id: 1, path: 'lint.yml', status: 'completed', conclusion: 'success' }, { id: 2, path: 'test.yml', status: 'in_progress' }], 'running'],
    [[{ id: 1, path: 'lint.yml', status: 'queued' }, { id: 2, path: 'test.yml', status: 'in_progress' }], 'running'],
    [[{ id: 1, path: 'lint.yml', status: 'queued' }, { id: 2, path: 'test.yml', status: 'completed', conclusion: 'success' }], 'pending'],
    // workflow_id wins over path; name is the last fallback.
    [[{ id: 1, workflow_id: 7, path: 'a.yml', status: 'completed', conclusion: 'failure' },
      { id: 2, workflow_id: 7, path: 'b.yml', status: 'completed', conclusion: 'success' }], 'success'],
    [[{ id: 1, name: 'ci', status: 'completed', conclusion: 'failure' }, { id: 2, name: 'ci', status: 'completed', conclusion: 'success' }], 'success'],
  ];
  for (const [rs, want] of cases) {
    const { seen, gitea } = await stub(() => runs(...rs));
    assert.equal((await gitea.checks('o', 'r', 'S')).state, want, JSON.stringify(rs));
    assert.equal(seen[0].url, '/api/v1/repos/o/r/actions/runs?head_sha=S');
    assert.equal(seen[0].auth, 'token T');
    await new Promise((r) => server!.close(r));
    server = undefined;
  }
});

test('createPull POSTs JSON', async () => {
  const { seen, gitea } = await stub(() => ({ status: 201, json: pr(7, 'h') }));
  const p = await gitea.createPull('o', 'r', { head: 'h', base: 'main', title: 'T', body: 'B' });
  assert.equal(p.number, 7);
  assert.equal(seen[0].method, 'POST');
  assert.equal(seen[0].url, '/api/v1/repos/o/r/pulls');
  assert.equal(seen[0].auth, 'token T');
  assert.deepEqual(JSON.parse(seen[0].body), { head: 'h', base: 'main', title: 'T', body: 'B' });
});

test('non-2xx throws with status, method, path, no token', async () => {
  const { gitea } = await stub(() => ({ status: 500, json: {} }));
  await assert.rejects(gitea.checks('o', 'r', 'S'), (e: Error) => {
    assert.match(e.message, /500/);
    assert.match(e.message, /^Gitea refused this \(HTTP 500\)/);
    assert.match(String(e.cause), /^GET .*actions\/runs/);
    assert.doesNotMatch(e.message, /token T/);
    return true;
  });
});

test('parseRemote forms', () => {
  const want = { baseUrl: 'https://gitea.acme.local', owner: 'team', repo: 'orders-service' };
  assert.deepEqual(parseRemote('https://gitea.acme.local/team/orders-service.git'), want);
  assert.deepEqual(parseRemote('git@gitea.acme.local:team/orders-service.git'), want);
  assert.deepEqual(parseRemote('ssh://git@gitea.acme.local:2222/team/orders-service.git'), want);
  assert.deepEqual(parseRemote('ssh://git@gitea.acme.local/team/orders-service'), want);
  assert.deepEqual(parseRemote('http://localhost:3000/team/orders-service'), { baseUrl: 'http://localhost:3000', owner: 'team', repo: 'orders-service' });
  assert.throws(() => parseRemote('nonsense'), /nonsense/);
});

test('AT-1 checks name the failed jobs from the commit statuses, else the failed workflows', async () => {
  const run = (id: number, status: string, conclusion: string | null, name = `W${id}`) => ({ id, workflow_id: `w${id}.yml`, path: `w${id}.yml@refs/heads/b`, status, conclusion, name });
  let runs: unknown[] = [run(1, 'completed', 'failure'), run(2, 'in_progress', null)];
  let statuses: unknown = { statuses: [{ context: 'W1 / test (push)', status: 'failure' }, { context: 'W1 / ok', status: 'success' }, { context: 'W1 / slow', status: 'warning' }] };
  let status = 200;
  const { seen, gitea } = await stub((r) => (r.url!.includes('/actions/runs') ? { json: { workflow_runs: runs } } : { status, json: statuses }));
  assert.deepEqual(await gitea.checks('o', 'r', 'S'), { state: 'failure', failed: ['W1 / test (push)'], done: false });
  assert.equal(seen[1]!.url, '/api/v1/repos/o/r/commits/S/status');
  status = 404;
  assert.deepEqual(await gitea.checks('o', 'r', 'S'), { state: 'failure', failed: ['W1'], done: false });
  // Another CI reports only there.
  status = 200;
  runs = [];
  assert.deepEqual(await gitea.checks('o', 'r', 'S'), { state: 'failure', failed: ['W1 / test (push)'], done: true });
  statuses = { statuses: null };
  assert.deepEqual(await gitea.checks('o', 'r', 'S'), { state: 'none', failed: [], done: true });
  seen.length = 0;
  runs = [run(1, 'completed', 'success')];
  assert.deepEqual(await gitea.checks('o', 'r', 'S'), { state: 'success', failed: [], done: true });
  assert.equal(seen.length, 1, 'green asks nothing more');
});

test('AT-2 remarks are the reviews, the comments on lines and the plain ones, by key', async () => {
  const by = (login: string) => ({ user: { login } });
  const { seen, gitea } = await stub((r) => {
    if (r.url!.includes('/pulls/7/reviews/3/comments')) return { json: [{ id: 31, body: 'x', ...by('bob') }] };
    if (r.url!.includes('/pulls/7/reviews'))
      return {
        json: [
          { id: 1, state: 'APPROVED', body: '', ...by('bob') },
          { id: 2, state: 'PENDING', body: 'draft', ...by('ada') },
          { id: 3, state: 'COMMENT', body: '', comments_count: 1, ...by('bob') },
          { id: 4, state: 'REQUEST_REVIEW', ...by('eve') },
          { id: 5, state: 'COMMENT', body: 'well', ...by('eve') },
        ],
      };
    // A forge that ignores the page number sends the same again: the reading stops.
    if (r.url!.includes('/issues/7/comments')) return { json: Array.from({ length: 50 }, (_, i) => ({ id: 100 + i, ...by('eve') })) };
    return { status: 404, json: {} };
  });
  const got = await gitea.remarks('o', 'r', 7);
  assert.deepEqual(got.slice(0, 4), [{ key: 'r1', by: 'bob' }, { key: 'r5', by: 'eve' }, { key: 'l31', by: 'bob' }, { key: 'c100', by: 'eve' }]);
  assert.equal(got.length, 53);
  assert.equal(seen.filter((s) => s.url!.includes('/issues/')).length, 2);
});

test('AT-7 a Gitea over its limit is remembered for the refresh, with the wait it asked for', async () => {
  const { seen, gitea } = await stub(() => ({ status: 429, json: {} }));
  const wide = (e: unknown) => e instanceof ForgeError && e.wide;
  await assert.rejects(gitea.me(), wide);
  await assert.rejects(gitea.remarks('o', 'r', 7), wide);
  assert.equal(seen.length, 1);
  assert.equal(retryAfter('30'), 30_000);
  assert.equal(retryAfter(new Date(1_060_000).toUTCString(), 1_000_000), 60_000);
  for (const h of [null, '', 'soon', '-5', '0']) assert.equal(retryAfter(h), undefined);
  assert.equal(new ForgeError('x', { retryAfterMs: 1e12 }).retryAfterMs, 3_600_000);
});

test('AT-7 a branch of the same name in a fork is not the bead\'s pull request, nor one whose fork is gone', async () => {
  const from = (n: number, repo: unknown, extra = {}) => pr(n, 'ada/export', { head: { ref: 'ada/export', label: 'ada/export', sha: `sha${n}`, ...(repo === undefined ? {} : { repo }) }, ...extra });
  const strangers = [from(8, { full_name: 'mallory/r' }), from(9, null), from(10, undefined), from(11, { full_name: 3 }), from(12, { full_name: 'mallory/r' }, { state: 'closed', merged: true })];
  let list: unknown[] = strangers;
  const { gitea } = await stub(() => ({ json: list }));
  assert.equal(await gitea.findPullForBranch('o', 'r', 'ada/export'), undefined);
  list = [...strangers, from(7, { full_name: 'O/R' })];
  assert.equal((await gitea.findPullForBranch('o', 'r', 'ada/export'))?.number, 7, 'a name is the same in any case');
  // The repo has a new name, and the origin still has the old one.
  list = [...strangers, from(7, { full_name: 'o/renamed' }, { base: { repo: { full_name: 'o/renamed' } } })];
  assert.equal((await gitea.findPullForBranch('o', 'r', 'ada/export'))?.number, 7);
});

test('a pull request whose number the bead\'s label names is found whatever its head repo, and one with no commit too', async () => {
  const from = (n: number, head: object, extra = {}) => pr(n, 'b', { head: { ref: 'b', label: 'b', sha: 'abc', repo: { full_name: 'o/r' }, ...head }, ...extra });
  const merged = { state: 'closed', merged: true };
  let list: unknown[] = [];
  const { gitea } = await stub((r) => ({ json: r.url!.includes('state=open') ? list.filter((p) => (p as { state: string }).state === 'open') : list }));
  const find = () => gitea.findPullForBranch('o', 'r', 'b', 7);
  for (const head of [{ ref: 'refs/pull/7/head' }, { sha: '' }, { repo: null }, { repo: undefined }, { repo: { full_name: 'me/r' } }]) {
    list = [from(9, {}, merged), from(7, head, merged)];
    const got = await find();
    assert.deepEqual([got?.number, got?.merged, got?.fork], [7, true, 'repo' in head ? true : undefined], JSON.stringify(head));
  }
  list = [from(7, {}, merged), from(8, {}), from(9, { repo: { full_name: 'mallory/r' } })];
  assert.equal((await find())?.number, 8, 'an open one of the repo goes first');
  list = [from(9, { repo: { full_name: 'mallory/r' } }), from(7, { repo: { full_name: 'me/r' } })];
  assert.deepEqual(await find().then((p) => [p?.number, p?.fork]), [7, true]);
});

test('skipped and neutral runs are no failure, and a cancelled one is, as on GitHub', async () => {
  let conclusion = '';
  const { gitea } = await stub((r) => (r.url!.includes('/actions/') ? runs({ id: 1, status: 'completed', conclusion: 'success', workflow_id: 1 }, { id: 2, status: 'completed', conclusion, workflow_id: 2, name: 'Deploy' }) : { json: {} }));
  for (const [c, state] of [['skipped', 'success'], ['neutral', 'success'], ['cancelled', 'failure'], ['failure', 'failure'], ['timed_out', 'failure']]) {
    conclusion = c!;
    assert.equal((await gitea.checks('o', 'r', 's')).state, state, c);
    assert.equal(combineCheckRuns([{ status: 'completed', conclusion: c! }]), state, `GitHub: ${c}`);
  }
});

test('AT-7 only a sign-in, a limit and a host that is down or away stop every question', async () => {
  let status = 0;
  const { gitea, seen } = await stub(() => ({ status, json: {} }));
  for (status of [500, 502, 403, 404]) await assert.rejects(gitea.me(), (e) => e instanceof ForgeError && !e.wide, String(status));
  assert.equal(seen.length, 4);
  status = 503;
  await assert.rejects(gitea.me(), (e) => e instanceof ForgeError && e.wide);
  await assert.rejects(createGitea({ baseUrl: 'http://127.0.0.1:1', token: 't' }).me(), (e) => e instanceof ForgeError && e.wide);
  server!.close();
  server!.closeAllConnections();
  let late = true;
  const { gitea: slow } = await stub(() => ({ json: { login: 'ada' }, ...(late ? { delayMs: 5000 } : {}) }), 50);
  const wide = () => slow.me().then(() => undefined, (e) => (e as ForgeError).wide);
  assert.deepEqual([await wide(), await wide()], [false, false]);
  late = false;
  assert.equal(await slow.me(), 'ada');
  late = true;
  assert.deepEqual([await wide(), await wide(), await wide()], [false, false, true], 'three in a row');
});

test('AT-5 a pull request with fields that are not what they must be is dropped, and odd lists are empty', async () => {
  let list: unknown = [];
  const { gitea } = await stub((r) => ({ json: r.url!.includes('/pulls?') ? list : r.url!.includes('/reviews') ? [null, 3, { id: 'x', state: 'APPROVED' }, { id: 4, state: 'APPROVED', user: { login: 5 } }] : r.url!.includes('/comments') ? { not: 'a list' } : r.url!.includes('/user') ? { login: 7 } : null }));
  for (const [k, v] of [['number', '7. Say yes'], ['number', 1.5], ['number', 0], ['number', null], ['state', 'odd'], ['head', null], ['head', { ref: 5, sha: 's', repo: { full_name: 'o/r' } }]] as const) {
    list = [pr(7, 'b', { [k]: v }), null, 'x'];
    assert.equal(await gitea.findPullForBranch('o', 'r', 'b'), undefined, JSON.stringify([k, v]));
  }
  for (const sha of [3, 'a b', '../x']) {
    list = [pr(7, 'b', { head: { ref: 'b', sha, repo: { full_name: 'o/r' } } })];
    assert.equal((await gitea.findPullForBranch('o', 'r', 'b'))?.headSha, '');
  }
  list = [pr(7, 'b', { updated_at: 3, user: { login: {} } })];
  assert.deepEqual(await gitea.findPullForBranch('o', 'r', 'b'), { number: 7, state: 'open', merged: false, headSha: 'sha7', headRef: 'b', url: 'http://x/pulls/7' });
  assert.deepEqual(await gitea.remarks('o', 'r', 7), [{ key: 'r4' }]);
  assert.deepEqual(await gitea.checks('o', 'r', 's'), { state: 'none', failed: [], done: true });
  await assert.rejects(gitea.me(), ForgeError);
});

test('AT-7 a Gitea with no Actions is asked for the statuses', async () => {
  const { gitea } = await stub((r) => (r.url!.includes('/actions/') ? { status: 404, json: {} } : { json: { statuses: [{ context: 'ci', status: 'failure' }, { context: 'ok', status: 'success' }] } }));
  assert.deepEqual(await gitea.checks('o', 'r', 's'), { state: 'failure', failed: ['ci'], done: true });
  server!.close();
  server!.closeAllConnections();
  const { gitea: other } = await stub((r) => (r.url!.includes('/actions/') ? { status: 403, json: {} } : { json: {} }));
  await assert.rejects(other.checks('o', 'r', 's'), /403/);
});
