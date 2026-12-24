import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baseEnv, runWith } from './fixtures/env.ts';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../src/core/exec.ts';
import { Beads } from '../src/core/bd.ts';
import { buildCtx } from '../src/cli/ctx.ts';
import { createServer, type CockpitModel } from '../src/cockpit/server.ts';
import { startAppServer } from '../src/cockpit/app-server.ts';
import { newToken } from '../src/cockpit/auth.ts';
import { tmpDir } from './fixtures/tmp.ts';
import { readQueue, writeQueue } from '../src/core/queue-store.ts';
import type { ListedBead } from '../src/core/bd.ts';
import { readBinding, writeBinding } from '../src/core/binding.ts';
import { WorkQueue } from '../src/cockpit/queue-runner.ts';

const TOKEN = 'c'.repeat(64);
const H = { 'x-strand-key': TOKEN };

function sandboxEnv(ws = tmpDir('strand-api-')): NodeJS.ProcessEnv {
  const cfg = join(ws, 'config');
  const env: NodeJS.ProcessEnv = { ...baseEnv(), STRAND_WORKSPACE: ws, XDG_CONFIG_HOME: cfg, APPDATA: cfg, HOME: cfg, USERPROFILE: cfg };
  delete env.STRAND_GITEA_URL;
  delete env.STRAND_GITEA_TOKEN;
  return env;
}

const board = { cards: [{ id: 't-1' }], wip: { build: 1, review: 0, limits: { build: 3, review: 3 }, mode: 'warn' } };
const fake = (over: Partial<Record<keyof CockpitModel, unknown>> = {}) =>
  ({
    board: async () => board,
    detail: async (id: string) => {
      if (id === 'nope') throw Object.assign(new Error('Bead nope was not found. It may be deleted, or the id is wrong.'), { code: 'NOT_FOUND' });
      return { id, title: 'T' };
    },
    epics: async () => [{ id: 'e-1' }],
    epicTree: async (id: string) => {
      if (id === 'nope') throw Object.assign(new Error('Bead nope was not found. It may be deleted, or the id is wrong.'), { code: 'NOT_FOUND' });
      return { id, nodes: [], links: [], lost: 0, gates: 0 };
    },
    milestones: async () => [{ id: 'm-1' }],
    starts: async () => [{ id: 't-1', title: 'T' }],
    invalidate: () => {},
    ...over,
  }) as unknown as CockpitModel;

async function app(model: CockpitModel, errs: string[] = []) {
  const ctx = { ...buildCtx(sandboxEnv()), err: (l: string) => errs.push(l) };
  return createServer({ ctx, token: TOKEN, allowedHosts: 'any', model });
}

const ROUTES = ['/api/board', '/api/beads/t-1', '/api/epics', '/api/epics/e-1/tree', '/api/milestones', '/api/starts'];

test('every read route is 401 without the key', async () => {
  const s = await app(fake());
  for (const url of ROUTES) assert.equal((await s.inject(url)).statusCode, 401, url);
  await s.close();
});

test('the routes of the removed pages are gone', async () => {
  const s = await app(fake());
  for (const page of ['brief', 'review']) assert.equal((await s.inject({ url: `/api/${page}`, headers: H })).statusCode, 404, page);
  await s.close();
});

test('routes return the model JSON with no-store', async () => {
  const s = await app(fake());
  const want: Record<string, unknown> = {
    '/api/board': board,
    '/api/beads/t-1': { id: 't-1', title: 'T' },
    '/api/epics': [{ id: 'e-1' }],
    '/api/epics/e-1/tree': { id: 'e-1', nodes: [], links: [], lost: 0, gates: 0 },
    '/api/milestones': [{ id: 'm-1' }],
    '/api/starts': [{ id: 't-1', title: 'T' }],
  };
  for (const url of ROUTES) {
    const r = await s.inject({ url, headers: H });
    assert.equal(r.statusCode, 200, url);
    assert.deepEqual(r.json(), want[url]);
    assert.equal(r.headers['cache-control'], 'no-store');
  }
  assert.equal((await s.inject({ url: '/api/health', headers: H })).headers['cache-control'], 'no-store');
  await s.close();
});

test('unknown bead is 404', async () => {
  const s = await app(fake());
  const r = await s.inject({ url: '/api/beads/nope', headers: H });
  assert.equal(r.statusCode, 404);
  assert.deepEqual(r.json(), { error: 'Bead nope was not found. It may be deleted, or the id is wrong.' });
  await s.close();
});

test('Beads unavailable is 503 with its message; anything else is 500 and logged', async () => {
  const errs: string[] = [];
  const s = await app(
    fake({
      board: async () => {
        throw new Error('Beads had a problem. Try again. x');
      },
      epics: async () => {
        throw new Error('secret detail');
      },
    }),
    errs,
  );
  const a = await s.inject({ url: '/api/board', headers: H });
  assert.equal(a.statusCode, 503);
  assert.deepEqual(a.json(), { error: 'Beads had a problem. Try again. x' });
  const b = await s.inject({ url: '/api/epics', headers: H });
  assert.equal(b.statusCode, 500);
  assert.deepEqual(b.json(), { error: 'Something went wrong in Strand. Try again, or restart Strand.' });
  assert.ok(errs.some((e) => e === 'cockpit: GET /api/epics failed: secret detail'));
  await s.close();
});

const hasBd = await run('bd', ['--version']).then((r) => r.code === 0, () => false);

test('the app server serves /api/board from a real Model', { skip: hasBd ? false : 'bd not on PATH' }, async () => {
  const ws = tmpDir('strand-api-real-');
  const tracker = join(ws, 'tracker');
  mkdirSync(tracker, { recursive: true });
  await run('git', ['init', '-q'], { cwd: tracker });
  const init = await runWith('bd', ['init', '--prefix', 't'], { cwd: tracker, env: { ...baseEnv(), BD_NON_INTERACTIVE: '1' } });
  assert.equal(init.code, 0, init.stderr);
  await new Beads(tracker).create({ title: 'A task', type: 'task', priority: 2 });
  const key = newToken();
  const { port, close } = await startAppServer({ ctx: buildCtx(sandboxEnv(ws)), token: key, port: 0 });
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/board`, { headers: { 'x-strand-key': key } });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { cards: { title: string }[] };
    assert.deepEqual(body.cards.map((c) => c.title), ['A task']);
  } finally {
    await close();
  }
});

test('malformed bead ids are 404 without reaching the model or being echoed', async () => {
  const seen: string[] = [];
  const s = await app(fake({ detail: async (id: string) => (seen.push(id), { id }) }));
  for (const id of ['--help', 'a%2Fb', '%00', 'x'.repeat(200)]) {
    const r = await s.inject({ url: `/api/beads/${id}`, headers: H });
    assert.equal(r.statusCode, 404, id);
    assert.deepEqual(r.json(), { error: 'No bead has this id.' });
  }
  assert.deepEqual(seen, []);
  await s.close();
});

test('no-store is on every /api response: 401, 403, 404, 500, 503', async () => {
  const hostile = await createServer({ ctx: buildCtx(sandboxEnv()), token: TOKEN, allowedHosts: ['127.0.0.1:1'], model: fake() });
  const r403 = await hostile.inject({ url: '/api/board', headers: { ...H, host: 'evil.example' } });
  assert.equal(r403.statusCode, 403);
  assert.equal(r403.headers['cache-control'], 'no-store');
  await hostile.close();
  const s = await app(
    fake({
      board: async () => {
        throw new Error('Beads had a problem. Try again. x');
      },
      epics: async () => {
        throw new Error('boom');
      },
    }),
  );
  const cases: [string, Record<string, string>, number][] = [
    ['/api/board', {}, 401],
    ['/api/beads/nope', H, 404],
    ['/api/beads/--help', H, 404],
    ['/api/epics/nope/tree', H, 404],
    ['/api/epics/--help/tree', H, 404],
    ['/api/unknown', H, 404],
    ['/api/epics', H, 500],
    ['/api/board', H, 503],
  ];
  for (const [url, headers, code] of cases) {
    const r = await s.inject({ url, headers });
    assert.equal(r.statusCode, code, url);
    assert.equal(r.headers['cache-control'], 'no-store', `${url} ${code}`);
  }
  await s.close();
});

test('a non-Fastify error carrying statusCode 404 is still a 500 with no leak', async () => {
  const errs: string[] = [];
  const ctx = { ...buildCtx(sandboxEnv()), err: (l: string) => errs.push(l) };
  const s = await createServer({
    ctx,
    token: TOKEN,
    allowedHosts: 'any',
    routes: (a) => {
      a.get('/api/leak', async () => {
        throw Object.assign(new Error('secret-path /etc/x'), { statusCode: 404 });
      });
    },
  });
  const r = await s.inject({ url: '/api/leak', headers: H });
  assert.equal(r.statusCode, 500);
  assert.deepEqual(r.json(), { error: 'Something went wrong in Strand. Try again, or restart Strand.' });
  assert.ok(!r.body.includes('secret'));
  assert.equal(errs.length, 1);
  await s.close();
});

/* ---------- bead actions: delete, links, comments, close as won't do, reopen ---------- */

const listed = (id: string, o: Partial<ListedBead> = {}): ListedBead => ({ id, title: id, status: 'open', priority: 2, issue_type: 'task', labels: [], dependencies: [], ...o });

/** A server over fake beads that record every write, with optional live terminals and a work queue. */
async function actionApp(rows: ListedBead[], o: { live?: string[]; queued?: string[] } = {}) {
  const ws = tmpDir('strand-api-act-');
  const writes: string[] = [];
  const set = (ids: string[], o: Partial<ListedBead>) => rows.filter((b) => ids.includes(b.id)).forEach((b) => Object.assign(b, o));
  const beads = {
    listAll: async () => structuredClone(rows),
    delete: async (id: string) => void writes.push(`delete ${id}`),
    close: async (id: string, reason: string) => void writes.push(`close ${id} ${reason}`),
    reopen: async (id: string) => void writes.push(`reopen ${id}`),
    setStatus: async (id: string, st: string) => void writes.push(`status ${id} ${st}`),
    comment: async (id: string, text: string) => void writes.push(`comment ${id} ${text}`),
    addDep: async (id: string, on: string) => void writes.push(`dep ${id} ${on}`),
    relate: async (a: string, b: string) => void writes.push(`relate ${a} ${b}`),
    removeDep: async (id: string, on: string) => void writes.push(`undep ${id} ${on}`),
    list: async () => [],
    closeContainer: async (id: string) => void (writes.push(`close ${id}`), set([id], { status: 'closed' })),
    updateMany: async (ids: string[], f: { parent?: string; addLabels?: string[]; removeLabels?: string[] }) => {
      writes.push(`update ${ids.join(' ')} ${f.parent === undefined ? `-${(f.removeLabels ?? []).join(',')} +${(f.addLabels ?? []).join(',')}` : `parent ${f.parent}`}`);
      if (f.parent !== undefined) set(ids, { parent: f.parent || undefined });
      else for (const b of rows) if (ids.includes(b.id)) b.labels = [...b.labels.filter((l) => !f.removeLabels?.includes(l)), ...(f.addLabels ?? [])];
    },
    create: async (i: { title: string; type: string; due?: string }) => {
      writes.push(`create ${i.type} ${i.title} ${i.due ?? '-'}`);
      return { id: 't-new', title: i.title, issue_type: i.type, priority: 2, status: 'open', labels: [], dependencies: [] };
    },
  };
  const ctx = { ...buildCtx(sandboxEnv(ws)), err: () => {}, beads: beads as never };
  const terminals = { liveFor: (id: string) => (o.live?.includes(id) ? { id: 'term-1' } : undefined), typeLine: () => 0 };
  const file = join(ws, 'queue.json');
  writeQueue(file, o.queued ?? []);
  const queue = new WorkQueue({
    file,
    limit: () => 0,
    beads: async () => new Map(rows.map((r) => [r.id, r])),
    cwdFor: () => ws,
    terminals: { list: () => [], start: () => { throw new Error('not in this test'); } },
    comment: async () => {},
    warn: () => {},
  });
  const inv = { n: 0 };
  const model = fake({ invalidate: () => void inv.n++ });
  const s = await createServer({ ctx, token: TOKEN, allowedHosts: 'any', model, terminals: terminals as never, queue });
  const call = (method: 'POST' | 'DELETE', url: string, payload?: unknown) => s.inject({ method, url, headers: H, ...(payload === undefined ? {} : { payload: payload as never }) });
  return { s, call, writes, inv, file, trackerDir: ctx.config.trackerDir };
}

test('DELETE /api/beads/:id deletes, takes the bead off the queue, unbinds it and invalidates', async () => {
  const x = await actionApp([listed('t-1'), listed('t-2')], { queued: ['t-1', 't-2'] });
  writeBinding(x.trackerDir, 's1', { bead: 't-1' });
  const r = await x.call('DELETE', '/api/beads/t-1');
  assert.deepEqual([r.statusCode, r.json()], [200, { deleted: true }]);
  assert.deepEqual(x.writes, ['delete t-1']);
  assert.deepEqual(readQueue(x.file), ['t-2']);
  assert.equal(readBinding(x.trackerDir, 's1').bead, undefined);
  assert.equal(x.inv.n, 1);
  await x.s.close();
});

test('delete and close are refused with 409 while the bead has a live cockpit terminal, and write nothing', async () => {
  const x = await actionApp([listed('t-1')], { live: ['t-1'] });
  for (const [method, url, body] of [['DELETE', '/api/beads/t-1', undefined], ['POST', '/api/beads/t-1/close', { reason: 'dupe' }]] as const) {
    const r = await x.call(method, url, body);
    assert.deepEqual([r.statusCode, r.json()], [409, { error: 'Stop the session first.' }], url);
  }
  assert.deepEqual(x.writes, []);
  await x.s.close();
});

test('every bead action route is 404 for a malformed or unknown id, and runs no bd write', async () => {
  const x = await actionApp([listed('t-1'), listed('t-2')]);
  const routes: ['POST' | 'DELETE', string, unknown][] = [
    ['DELETE', '', undefined],
    ['POST', '/links', { action: 'add', kind: 'blocks', target: 't-1' }],
    ['POST', '/comments', { text: 'hi' }],
    ['POST', '/close', { reason: 'dupe' }],
    ['POST', '/reopen', {}],
  ];
  for (const id of ['--help', 'a%2Fb', 't-nope']) {
    for (const [method, tail, body] of routes) {
      const r = await x.call(method, `/api/beads/${id}${tail}`, body);
      assert.equal(r.statusCode, 404, `${method} ${id}${tail}`);
      assert.ok(/was not found|No bead has this id/.test(r.json().error), `${method} ${id}${tail}`);
    }
  }
  assert.deepEqual(x.writes, []);
  await x.s.close();
});

test('POST /api/beads/:id/comments adds the comment as typed; blank or over-long is 400', async () => {
  const x = await actionApp([listed('t-1')]);
  const ok = await x.call('POST', '/api/beads/t-1/comments', { text: 'Checked with the team.\n--keep' });
  assert.deepEqual([ok.statusCode, ok.json()], [200, { ok: true }]);
  assert.deepEqual(x.writes, ['comment t-1 Checked with the team.\n--keep']);
  for (const text of ['  ', 'x'.repeat(10_001), 5]) {
    const r = await x.call('POST', '/api/beads/t-1/comments', { text });
    assert.equal(r.statusCode, 400, String(text).slice(0, 10));
  }
  assert.equal(x.writes.length, 1);
  await x.s.close();
});

test('links, close and reopen routes map the core answers to 200, 400 and 409', async () => {
  const x = await actionApp([listed('t-1'), listed('t-2'), listed('t-br', { labels: ['branch:kmg/x'] }), listed('t-cl', { status: 'closed' })], { queued: ['t-1'] });
  const add = await x.call('POST', '/api/beads/t-1/links', { action: 'add', kind: 'blocks', target: 't-2' });
  assert.deepEqual([add.statusCode, add.json()], [200, { ok: true }]);
  assert.deepEqual(x.writes, ['dep t-2 t-1']);
  const self = await x.call('POST', '/api/beads/t-1/links', { action: 'add', kind: 'blocks', target: 't-1' });
  assert.deepEqual([self.statusCode, self.json()], [400, { error: 'A bead cannot link to itself.' }]);
  const missing = await x.call('POST', '/api/beads/t-1/links', { action: 'remove', kind: 'related', target: 't-2' });
  assert.deepEqual([missing.statusCode, missing.json()], [409, { error: 'This link is gone already.' }]);
  const blank = await x.call('POST', '/api/beads/t-1/close', { reason: '' });
  assert.equal(blank.statusCode, 400);
  const branch = await x.call('POST', '/api/beads/t-br/close', { reason: 'dupe' });
  assert.deepEqual([branch.statusCode, branch.json()], [409, { error: 'It has a branch. It closes when its PR merges.' }]);
  const closed = await x.call('POST', '/api/beads/t-1/close', { reason: 'dupe' });
  assert.deepEqual([closed.statusCode, closed.json()], [200, { closed: true }]);
  assert.deepEqual(readQueue(x.file), [], 'closed: off the queue');
  const reopened = await x.call('POST', '/api/beads/t-cl/reopen', {});
  assert.deepEqual([reopened.statusCode, reopened.json()], [200, { status: 'open' }]);
  const notClosed = await x.call('POST', '/api/beads/t-2/reopen', {});
  assert.deepEqual([notClosed.statusCode, notClosed.json()], [409, { error: 'It is not closed.' }]);
  assert.deepEqual(x.writes, ['dep t-2 t-1', "close t-1 won't do: dupe", 'reopen t-cl']);
  await x.s.close();
});

/* ---------- milestones ---------- */

test('AT-8 POST /api/milestones/assign sets or clears the milestone of one or more beads; a bad id is 400', async () => {
  const rows = [listed('t-1'), listed('t-2', { labels: ['milestone:t-m1'] }), listed('t-m1', { issue_type: 'milestone' }), listed('t-m2', { issue_type: 'milestone' })];
  const x = await actionApp(rows);
  const set = await x.call('POST', '/api/milestones/assign', { ids: ['t-1', 't-2'], milestone: 't-m2' });
  assert.deepEqual([set.statusCode, set.json()], [200, { changed: 2 }]);
  assert.deepEqual(x.writes, ['update t-1 t-2 -milestone:t-m1 +milestone:t-m2']);
  const clear = await x.call('POST', '/api/milestones/assign', { ids: ['t-2'], milestone: null });
  assert.deepEqual([clear.statusCode, clear.json()], [200, { changed: 1 }]);
  assert.equal(x.writes.at(-1), 'update t-2 -milestone:t-m2 +');
  const n = x.writes.length;
  for (const body of [{ ids: ['t-1'], milestone: 't-1' }, { ids: ['t-1'], milestone: '--help' }, { ids: [], milestone: 't-m1' }, { ids: ['t-1'] }, ['t-1']]) {
    const r = await x.call('POST', '/api/milestones/assign', body);
    assert.equal(r.statusCode, 400, JSON.stringify(body));
  }
  const unknown = await x.call('POST', '/api/milestones/assign', { ids: ['t-nope'], milestone: 't-m1' });
  assert.equal(unknown.statusCode, 404);
  assert.equal(x.writes.length, n, 'a refused call writes nothing');
  assert.ok(x.inv.n >= 2);
  await x.s.close();
});

test('POST /api/beads files a milestone with a title and an optional due date, and an epic', async () => {
  const x = await actionApp([]);
  const r = await x.call('POST', '/api/beads', { title: 'MVP', type: 'milestone', due: '2027-01-15' });
  assert.equal(r.statusCode, 201);
  assert.equal((await x.call('POST', '/api/beads', { title: 'Later', type: 'epic' })).statusCode, 201);
  assert.deepEqual(x.writes, ['create milestone MVP 2027-01-15', 'create epic Later -']);
  for (const more of [{ title: '' }, { colour: 'red' }, { type: 'epic', colour: 'mauve' }, { due: 'soon' }, { parent: 't-1' }, { type: 'epic', parent: 't-nope' }]) {
    assert.equal((await x.call('POST', '/api/beads', { title: 'MVP', type: 'milestone', ...more })).statusCode, 400, JSON.stringify(more));
  }
  assert.equal(x.writes.length, 2);
  await x.s.close();
});

test('closing an epic answers 409 with what to ask, and closes with the token of that answer only', async () => {
  const x = await actionApp([listed('t-e', { issue_type: 'epic' }), listed('t-1', { parent: 't-e' })]);
  const ask = await x.call('POST', '/api/containers/t-e/close', {});
  assert.deepEqual([ask.statusCode, ask.json().plan.beads], [409, [{ id: 't-1', title: 't-1' }]]);
  for (const token of ['nope', 5]) assert.ok((await x.call('POST', '/api/containers/t-e/close', { token })).statusCode >= 400);
  assert.deepEqual(x.writes, []);
  const done = await x.call('POST', '/api/containers/t-e/close', { token: ask.json().plan.token });
  assert.deepEqual([done.statusCode, done.json()], [200, { closed: true }]);
  assert.deepEqual(x.writes, ['close t-e']);
  await x.s.close();
});

test('an epic or a milestone goes only through its own routes, which refuse a live chat and children', async () => {
  const rows = () => [listed('t-e', { issue_type: 'epic' }), listed('t-1', { parent: 't-e' }), listed('t-m', { issue_type: 'milestone' })];
  const x = await actionApp(rows());
  assert.equal((await x.call('DELETE', '/api/beads/t-e')).statusCode, 409);
  assert.equal((await x.call('POST', '/api/beads/t-m/close', { reason: 'dupe' })).statusCode, 409);
  const kids = await x.call('POST', '/api/containers/t-e/delete', {});
  assert.deepEqual([kids.statusCode, kids.json().error], [409, '1 bead is under it. Move it to another epic first.']);
  for (const id of ['--help', 't-nope']) assert.equal((await x.call('POST', `/api/containers/${id}/delete`, {})).statusCode, 404);
  assert.equal((await x.call('POST', '/api/containers/t-1/close', {})).statusCode, 400);
  const ask = await x.call('POST', '/api/containers/t-m/delete', {});
  assert.equal((await x.call('POST', '/api/containers/t-m/delete', { token: ask.json().plan.token })).statusCode, 200);
  assert.deepEqual(x.writes, ['delete t-m']);
  await x.s.close();
  const y = await actionApp(rows(), { live: ['chat:t-m'] });
  for (const verb of ['close', 'delete']) assert.deepEqual((await y.call('POST', `/api/containers/t-m/${verb}`, {})).json(), { error: 'Stop its manager chat first.' });
  assert.deepEqual(y.writes, []);
  await y.s.close();
});

test('POST /api/epics/assign moves beads between epics and out, and not one that has moved meanwhile', async () => {
  const x = await actionApp([listed('t-e', { issue_type: 'epic' }), listed('t-f', { issue_type: 'epic' }), listed('t-1', { parent: 't-e' }), listed('t-2')]);
  const ok = await x.call('POST', '/api/epics/assign', { ids: ['t-1', 't-2'], epic: 't-f', from: { 't-1': 't-e', 't-2': null } });
  assert.deepEqual([ok.statusCode, ok.json()], [200, { changed: 2 }]);
  const stale = await x.call('POST', '/api/epics/assign', { ids: ['t-1'], epic: null, from: { 't-1': 't-e' } });
  assert.deepEqual([stale.statusCode, stale.json()], [409, { error: 't-1 is in t-f now. Nothing was changed.' }]);
  assert.equal((await x.call('POST', '/api/epics/assign', { ids: ['t-1'], epic: null, from: { 't-1': 't-f' } })).statusCode, 200);
  assert.deepEqual(x.writes, ['update t-1 t-2 parent t-f', 'update t-1 parent ']);
  for (const body of [{ ids: ['t-1'] }, { ids: ['t-1'], epic: '--help' }, { ids: ['t-1'], epic: 't-2' }, { ids: ['t-f'], epic: 't-f' }, { ids: ['t-1'], epic: 't-e', from: 5 }]) {
    assert.equal((await x.call('POST', '/api/epics/assign', body)).statusCode, 400, JSON.stringify(body));
  }
  await x.s.close();
});
