import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildCtx } from '../src/cli/ctx.ts';
import { cockpitQueue } from '../src/cockpit/app-server.ts';
import { Model } from '../src/cockpit/model.ts';
import { createServer } from '../src/cockpit/server.ts';
import type { ListedBead } from '../src/core/bd.ts';
import { chatKey } from '../src/core/chats.ts';
import { managerFor, recordEnd, recordManagerStart, recordStart, writeEntry } from '../src/core/sessions.ts';
import { HostSkewError, HostTerminals, connectHost, type CockpitTerminals } from '../src/host/client.ts';
import { createRecords } from '../src/host/records.ts';
import { Terminals, type SpawnPty } from '../src/host/terminals.ts';
import { archivePending } from '../src/core/archive.ts';
import { baseEnv } from './fixtures/env.ts';
import { RIG_KEY, RecordingPty, hostRig } from './fixtures/host-rig.ts';
import { inProcess } from './fixtures/terminals.ts';
import { tmpDir } from './fixtures/tmp.ts';

const TOKEN = 'e'.repeat(64);
const sid = (n: number) => `${String(n).repeat(8)}-0123-4abc-8def-0123456789ab`;
const UUID = /^[0-9a-f]{8}-[0-9a-f-]{27}$/;

const row = (id: string, over: Partial<ListedBead> = {}): ListedBead => ({
  id, title: `title ${id}`, status: 'open', priority: 2, issue_type: 'task', labels: ['repo:app'], dependencies: [], acceptance_criteria: '', ...over,
});

/** A pty whose kill ends it, as a real one does. */
class Pty extends RecordingPty {
  kill() {
    this.exit(0);
  }
}

async function setup(t: TestContext, o: { maxSessions?: number; wrap?: (c: CockpitTerminals) => CockpitTerminals; unavailable?: boolean } = {}) {
  const ws = tmpDir('strand-chats-');
  mkdirSync(join(ws, 'app'));
  const home = join(ws, 'home');
  const env: NodeJS.ProcessEnv = { ...baseEnv(), STRAND_WORKSPACE: ws, XDG_CONFIG_HOME: home, APPDATA: home, HOME: home, USERPROFILE: home };
  for (const k of ['STRAND_GITEA_URL', 'STRAND_GITEA_TOKEN', 'CLAUDE_CONFIG_DIR', 'STRAND_ARTEFACTS_VCS']) delete env[k];
  const rows = [
    row('t-e1', { issue_type: 'epic', labels: [] }),
    row('t-m1', { issue_type: 'milestone', labels: [] }),
    row('t-e9', { issue_type: 'epic', labels: [], status: 'closed' }),
    row('t-1', { parent: 't-e1' }),
    row('t-2'),
  ];
  const writes: string[] = [];
  const write = (name: string) => async (...a: unknown[]) => void writes.push([name, ...a].join(' '));
  const ctx = {
    ...buildCtx(env),
    err: () => {},
    beads: { listAll: async () => rows, show: async (id: string) => rows.find((r) => r.id === id), comments: async () => [], comment: write('comment'), claim: write('claim'), setStatus: write('setStatus'), close: write('close') } as never,
  };
  const tracker = ctx.config.trackerDir;
  const started: { args: string[]; cwd: string; pty: Pty }[] = [];
  const spawn: SpawnPty = (_file, args, opts) => {
    const pty = new Pty();
    started.push({ args, cwd: opts.cwd, pty });
    // What `strand manage` writes at its start.
    const at = (flag: string) => args[args.indexOf(flag) + 1]!;
    if (args[1] === 'manage' && args.includes('--session-id')) {
      const scope = args.includes('--epic') ? at('--epic') : args.includes('--milestone') ? at('--milestone') : 'workspace';
      recordManagerStart(tracker, { sessionId: at('--session-id'), scope });
    }
    return pty;
  };
  const records = createRecords({ trackerDir: tracker, artefactsVcs: 'none', env, comment: write('comment'), warn: () => {} });
  const manager = new Terminals({ spawn, nodePath: 'NODE', cliPath: 'CLI', maxSessions: o.maxSessions ?? 4, env: { PATH: 'p' }, onEnded: records.onEnded, onExited: records.onExited });
  const terminals = (o.wrap ?? ((c) => c))(inProcess(manager));
  const model = new Model(ctx);
  const queue = cockpitQueue(ctx, terminals, model);
  const app = await createServer({ ctx, token: TOKEN, uiDir: join(ws, 'no-ui'), allowedHosts: 'any', model, terminals: o.unavailable ? undefined : terminals, queue });
  t.after(() => app.close());
  const api = async (path: string, method = 'GET', body?: unknown) => {
    const r = await app.inject({
      method: method as 'GET',
      url: `/api${path}`,
      headers: { host: '127.0.0.1', origin: 'http://127.0.0.1', cookie: `strand_key=${TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
    });
    return { status: r.statusCode, body: r.json() as Record<string, any> };
  };
  const start = (scope: string, body: unknown = { mode: 'start' }) => api(`/chats/${scope}/session`, 'POST', body);
  /** An ended session of the chat, with a transcript when `text` is given. */
  const ended = (n: number, scope: string, text?: string) => {
    recordManagerStart(tracker, { sessionId: sid(n), scope });
    let transcriptPath: string | undefined;
    if (text !== undefined) {
      const dir = join(home, '.claude', 'projects', 'p');
      mkdirSync(dir, { recursive: true });
      transcriptPath = join(dir, `${sid(n)}.jsonl`);
      writeFileSync(transcriptPath, text);
    }
    recordEnd(tracker, { sessionId: sid(n) });
    const day = `2026-12-0${n}T10:00:00.000Z`;
    writeEntry(tracker, { ...managerFor(tracker, sid(n))!, startedAt: day, endedAt: day.replace('10', '11') });
    return transcriptPath;
  };
  return { ws, tracker, rows, writes, started, manager, model, queue, api, start, ended, records };
}

test('AT-10 POST starts strand manage in the workspace root with a server-made session id', async (t) => {
  const s = await setup(t);
  const cases: [string, string[]][] = [
    ['workspace', []],
    ['t-e1', ['--epic', 't-e1']],
    ['t-m1', ['--milestone', 't-m1']],
  ];
  for (const [scope, target] of cases) {
    const r = await s.start(scope);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const { args, cwd } = s.started.at(-1)!;
    assert.equal(cwd, s.ws);
    const id = args.at(-1)!;
    assert.match(id, UUID);
    assert.deepEqual(args, ['CLI', 'manage', ...target, '--session-id', id]);
    assert.equal(r.body.terminal.chat, scope);
    assert.equal(r.body.terminal.beadId, chatKey(scope));
  }
  assert.deepEqual(s.writes, []);
});

test('AT-10 a bad scope is 404, a closed one 409, a bad body 400, and nothing starts', async (t) => {
  const s = await setup(t);
  for (const scope of ['t-zz', 't-1', '--resume', '..%2Fx', 'a%20b', 'Workspace', 'x'.repeat(65)]) assert.equal((await s.start(scope)).status, 404, scope);
  assert.equal((await s.start('t-e9')).status, 409);
  s.ended(1, 'workspace');
  for (const body of [
    {},
    [],
    { mode: 'work' },
    { mode: 'specify' },
    { mode: 'start', cwd: '/tmp' },
    { mode: 'start', sessionId: sid(1) },
    { mode: 'resume' },
    { mode: 'resume', sessionId: '../x' },
    { mode: 'resume', sessionId: 5 },
    { mode: 'resume', sessionId: sid(1), prompt: 'x' },
  ]) assert.equal((await s.start('workspace', body)).status, 400, JSON.stringify(body));
  assert.equal(s.started.length, 0);
});

test('AT-10 one live terminal per chat, and resume only for a session of the chat', async (t) => {
  const s = await setup(t);
  s.ended(1, 't-e1');
  recordStart(s.tracker, { sessionId: sid(2), beadId: 't-e1' });
  assert.equal((await s.start('workspace', { mode: 'resume', sessionId: sid(1) })).status, 404);
  assert.equal((await s.start('t-e1', { mode: 'resume', sessionId: sid(2) })).status, 404, 'a bead session');
  const r = await s.start('t-e1', { mode: 'resume', sessionId: sid(1) });
  assert.equal(r.status, 201);
  assert.deepEqual(s.started[0]!.args, ['CLI', 'manage', '--epic', 't-e1', '--resume', sid(1)]);
  const again = await s.start('t-e1');
  assert.equal(again.status, 409);
  assert.match(again.body.error, /this chat already has a live terminal/);
  // Two starts at once: one wins.
  const both = await Promise.all([s.start('workspace'), s.start('workspace')]);
  assert.deepEqual(both.map((x) => x.status).sort(), [201, 409]);
});

test('AT-10 no terminals is 503, a host too old for chats 409 with what to do', async (t) => {
  const none = await setup(t, { unavailable: true });
  assert.equal((await none.start('workspace')).status, 503);
  const old = await setup(t, { wrap: (c) => ({ ...c, start: async () => Promise.reject(new HostSkewError('0.1.0')) }) });
  const r = await old.start('workspace');
  assert.equal(r.status, 409);
  assert.match(r.body.error, /Strand 0\.1\.0/);
});

test('a host from before manager chats, which refuses the field, reads as an older host', async (t) => {
  const h = await hostRig(t);
  const c = await connectHost(h.pipe, { key: RIG_KEY }, 'control');
  const real = c.request.bind(c);
  c.request = async (op, body, ms) => (op === 'start' && body && 'chat' in body ? { id: 1, ok: false, code: 'invalid', error: 'unknown field' } : real(op, body, ms));
  const terminals = new HostTerminals({ configDir: '/none', root: '/none', env: {}, ensure: async () => c, find: async () => c });
  t.after(() => terminals.close());
  await assert.rejects(terminals.start({ chat: { kind: 'workspace', scope: 'workspace' }, mode: 'start', cwd: h.cwd }), HostSkewError);
});

test('AT-11 GET gives the live terminal and the five newest unreleased sessions', async (t) => {
  const s = await setup(t);
  for (let n = 1; n <= 7; n++) s.ended(n, 't-e1');
  writeEntry(s.tracker, { ...managerFor(s.tracker, sid(6))!, released: true });
  s.ended(8, 'workspace');
  const r = await s.api('/chats/t-e1');
  assert.equal(r.status, 200);
  assert.equal(r.body.terminal, undefined);
  assert.deepEqual(r.body.sessions.map((x: { sessionId: string }) => x.sessionId), [7, 5, 4, 3, 2].map(sid));
  assert.deepEqual(Object.keys(r.body.sessions[0]).sort(), ['endedAt', 'sessionId', 'startedAt'], 'no transcript path');
  const { body } = await s.start('t-e1');
  assert.equal((await s.api('/chats/t-e1')).body.terminal.id, body.terminal.id);
  assert.equal((await s.api('/chats/..%2Fx')).status, 404);
});

test('AT-12 deleting a chat terminal ends it and its index entry', async (t) => {
  const s = await setup(t);
  const { body } = await s.start('t-e1');
  const id = s.started[0]!.args.at(-1)!;
  assert.equal(managerFor(s.tracker, id)!.endedAt, undefined);
  assert.equal((await s.api(`/terminals/${body.terminal.id}`, 'DELETE')).status, 200);
  assert.ok(managerFor(s.tracker, id)!.endedAt);
  const chat = (await s.api('/chats/t-e1')).body;
  assert.equal(chat.terminal, undefined);
  assert.deepEqual(chat.sessions.map((x: { sessionId: string }) => x.sessionId), [id]);
  await s.records.settle(1000);
});

test('AT-13 release is refused while live, then archives, empties the list and blocks a resume', async (t) => {
  const s = await setup(t);
  s.ended(1, 't-e1', '{"n":1}\n');
  s.ended(2, 't-e1', '{"n":2}\n');
  s.ended(3, 'workspace', '{"n":3}\n');
  const { body } = await s.start('t-e1');
  assert.equal((await s.api('/chats/t-e1/release', 'POST')).status, 409);
  assert.equal(managerFor(s.tracker, sid(1))!.released, undefined);
  await s.api(`/terminals/${body.terminal.id}`, 'DELETE');
  const r = await s.api('/chats/t-e1/release', 'POST');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { released: true });
  assert.deepEqual((await s.api('/chats/t-e1')).body.sessions, []);
  for (const n of [1, 2]) {
    const gz = join(s.tracker, 'artefacts', 't-e1', 'sessions', `${sid(n)}.jsonl.gz`);
    assert.equal(gunzipSync(readFileSync(gz)).toString('utf8'), `{"n":${n}}\n`);
    assert.deepEqual([managerFor(s.tracker, sid(n))!.released, managerFor(s.tracker, sid(n))!.archived], [true, true]);
  }
  const again = await s.start('t-e1', { mode: 'resume', sessionId: sid(1) });
  assert.equal(again.status, 409);
  assert.match(again.body.error, /released/);
  // Another chat keeps its list; a new conversation starts here.
  assert.equal((await s.api('/chats/workspace')).body.sessions.length, 1);
  assert.equal((await s.start('t-e1')).status, 201);
  assert.deepEqual(s.writes, [], 'no bead comment');
});

test('AT-13 a chat still running in a plain terminal is archived again, whole, when it ends after the release', async (t) => {
  const s = await setup(t);
  const file = s.ended(1, 'workspace', 'one')!;
  const { endedAt: _ended, ...live } = managerFor(s.tracker, sid(1))!;
  writeEntry(s.tracker, live);
  assert.equal((await s.api('/chats/workspace/release', 'POST')).status, 200);
  assert.equal(managerFor(s.tracker, sid(1))!.archived, true);
  appendFileSync(file, ' two');
  recordEnd(s.tracker, { sessionId: sid(1), transcriptPath: file }); // its SessionEnd hook
  const [gz] = await archivePending(s.tracker, { vcs: 'none' });
  assert.equal(gunzipSync(readFileSync(gz!)).toString('utf8'), 'one two');
  assert.deepEqual([managerFor(s.tracker, sid(1))!.released, managerFor(s.tracker, sid(1))!.archived], [true, true]);
});

test('AT-13 a transcript that cannot be archived is said, and the session is released all the same', async (t) => {
  const s = await setup(t);
  s.ended(1, 'workspace', 'x');
  mkdirSync(join(s.tracker, 'artefacts'), { recursive: true });
  writeFileSync(join(s.tracker, 'artefacts', 'workspace'), 'a file in the way');
  const r = await s.api('/chats/workspace/release', 'POST');
  assert.equal(r.status, 200);
  assert.match(r.body.warning, /1 transcript/);
  assert.deepEqual((await s.api('/chats/workspace')).body.sessions, []);
});

test('AT-13 release and start of one chat do not overlap', async (t) => {
  const s = await setup(t);
  s.ended(1, 'workspace', 'x');
  const [rel, st] = await Promise.all([s.api('/chats/workspace/release', 'POST'), s.start('workspace')]);
  assert.deepEqual([rel.status, st.status], [200, 201]);
  assert.equal(managerFor(s.tracker, s.started[0]!.args.at(-1)!)!.released, undefined);
});

test('AT-14 a live epic chat is no bead work: brief, board, detail, queue and the epic itself', async (t) => {
  const s = await setup(t, { maxSessions: 2 });
  assert.equal((await s.start('t-e1')).status, 201);
  s.model.invalidate();
  assert.deepEqual((await s.api('/brief')).body.sessions, []);
  const board = JSON.stringify((await s.api('/board')).body);
  assert.ok(!/"(liveSession|live|needsYou)":true/.test(board), board);
  const detail = await s.api('/beads/t-e1');
  assert.equal(detail.status, 200, JSON.stringify(detail.body));
  assert.equal(detail.body.id, 't-e1');
  assert.deepEqual(detail.body.sessions, [], 'the chat is no session of the epic');
  assert.ok(!/"(liveSession|live|needsYou)":true/.test(JSON.stringify(detail.body)), JSON.stringify(detail.body));
  assert.equal(s.rows[0]!.status, 'open');
  assert.deepEqual(s.writes, []);
  // The epic's own release and delete rules see no live session of the bead.
  assert.equal(await inProcess(s.manager).liveFor('t-e1'), undefined);
  assert.equal(await inProcess(s.manager).typeLine('t-e1', 'x'), 0);
  // The queue still fills its slots beside it, up to the terminal limit, which the chat counts toward.
  await s.queue.add(['t-2']);
  await s.queue.idle();
  assert.deepEqual(s.started.map((x) => x.args[1]), ['manage', 'work']);
  const full = await s.start('workspace');
  assert.equal(full.status, 409);
  assert.match(full.body.error, /terminal limit reached \(2\)/);
  assert.equal(existsSync(join(s.tracker, '.strand', 'bindings')), false);
});
