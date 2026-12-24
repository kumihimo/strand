import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { baseEnv, runWith } from './fixtures/env.ts';
import { createServer, type Server } from 'node:http';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../src/core/exec.ts';
import { Beads } from '../src/core/bd.ts';
import { buildCtx, type Ctx } from '../src/cli/ctx.ts';
import { recordEnd, recordStart, writeEntry } from '../src/core/sessions.ts';
import { criteriaHash } from '../src/core/criteria-hash.ts';
import { beadVersion } from '../src/core/edit-bead.ts';
import { collectBrief } from '../src/cli/commands/brief.ts';
import { Model } from '../src/cockpit/model.ts';
import type { ListedBead } from '../src/core/bd.ts';
import type { Gitea } from '../src/cli/ctx.ts';
import { addNews, takeNews } from '../src/core/news-store.ts';
import type { Checks, Forge } from '../src/core/forge.ts';
import { tmpDir } from './fixtures/tmp.ts';

const hasBd = await run('bd', ['--version']).then((r) => r.code === 0, () => false);
const skip = hasBd ? false : 'bd not on PATH';
const bdEnv = { ...baseEnv(), BD_NON_INTERACTIVE: '1' };

let ws = '';
let tracker = '';
let env: NodeJS.ProcessEnv = {};
let server: Server;
let giteaUrl = '';
let giteaHits = 0;
let failNextGitea = false;
const ids: Record<string, string> = {};
const STREAM_BRANCH = 'ada/stream-orders';
const OLD_BRANCH = 'ada/old-orders';
const STORY = 'As a user, I want orders streamed, so that I see them at once';
const VERIFIED = '- [x] Orders arrive in order (check: node --test) (verified: node --test passed)';
const UNVERIFIED = '- [ ] Orders arrive in order (check: node --test)';
const approved = (id: string) => new Beads(tracker).note(id, 'plan-approved 2026-11-01T10:00:00.000Z');

/** Counts every bd call the model makes through Beads. */
class CountingBeads extends Beads {
  calls: Record<string, number> = {};
  /** When set, listAll waits for it (to hold a refresh in flight). */
  hold?: Promise<void>;
  private bump(k: string) {
    this.calls[k] = (this.calls[k] ?? 0) + 1;
  }
  override async list() {
    this.bump('list');
    return super.list();
  }
  override async listAll() {
    this.bump('listAll');
    if (this.hold) await this.hold;
    return super.listAll();
  }
  override async show(id: string) {
    this.bump('show');
    return super.show(id);
  }
  override async ready() {
    this.bump('ready');
    return super.ready();
  }
  total(): number {
    return Object.values(this.calls).reduce((a, b) => a + b, 0);
  }
}

async function bd(args: string[]): Promise<string> {
  const r = await runWith('bd', args, { cwd: tracker, env: bdEnv });
  assert.equal(r.code, 0, `bd ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
}

function ctxWith(extra: NodeJS.ProcessEnv = {}): Ctx & { beads: CountingBeads } {
  const ctx = buildCtx({ ...env, ...extra }, { out: () => {}, err: () => {} });
  const beads = new CountingBeads(ctx.config.trackerDir);
  return { ...ctx, beads };
}

before(async () => {
  if (!hasBd) return;
  ws = tmpDir('strand-model-');
  tracker = join(ws, 'tracker');
  const repoDir = join(ws, 'orders-service');
  const cfg = join(ws, 'config');
  for (const d of [tracker, repoDir, cfg]) mkdirSync(d);
  for (const d of [tracker, repoDir]) await run('git', ['init', '-q'], { cwd: d });
  const init = await runWith('bd', ['init', '--prefix', 't'], { cwd: tracker, env: bdEnv });
  assert.equal(init.code, 0, init.stderr);
  const types = await runWith('bd', ['config', 'set', 'types.custom', 'milestone'], { cwd: tracker, env: bdEnv });
  assert.equal(types.code, 0, types.stderr);

  server = createServer((req, res) => {
    giteaHits++;
    if (failNextGitea) {
      failNextGitea = false;
      req.socket.destroy();
      return;
    }
    res.setHeader('Content-Type', 'application/json');
    if (req.url?.includes('/actions/runs')) {
      return res.end(JSON.stringify({ workflow_runs: [{ id: 1, status: 'completed', conclusion: 'success', workflow_id: 1 }] }));
    }
    if (req.url?.includes('/pulls')) {
      return res.end(
        JSON.stringify([
          { number: 7, state: 'open', merged: false, html_url: 'http://x/pr/7', head: { ref: STREAM_BRANCH, sha: 'abc', repo: { full_name: 'acme/orders-service' } } },
          { number: 9, state: 'closed', merged: false, html_url: 'http://x/pr/9', head: { ref: OLD_BRANCH, sha: 'def', repo: { full_name: 'acme/orders-service' } } },
        ]),
      );
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  giteaUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  await run('git', ['remote', 'add', 'origin', `${giteaUrl}/acme/orders-service.git`], { cwd: repoDir });

  env = { ...baseEnv(), STRAND_WORKSPACE: ws, XDG_CONFIG_HOME: cfg, APPDATA: cfg, HOME: cfg, USERPROFILE: cfg };
  delete env.STRAND_GITEA_URL;
  delete env.STRAND_GITEA_TOKEN;

  const beads = new Beads(tracker);
  const mk = async (key: string, i: Parameters<Beads['create']>[0]) => (ids[key] = (await beads.create(i)).id);
  await mk('E', { title: 'Orders epic', type: 'epic', priority: 1 });
  // E1: verified, has a PR (7) the forge reports as open with green CI.
  await mk('E1', {
    title: 'Stream orders',
    type: 'feature',
    priority: 1,
    parent: ids.E,
    description: STORY,
    acceptance: VERIFIED,
    labels: ['repo:orders-service', `branch:${STREAM_BRANCH}`, 'pr:acme/orders-service#7'],
  });
  // E4: verified, a PR (9) the forge reports as closed without a merge.
  await mk('E4', {
    title: 'Retire old orders',
    type: 'task',
    priority: 2,
    parent: ids.E,
    acceptance: VERIFIED,
    labels: ['repo:orders-service', `branch:${OLD_BRANCH}`, 'pr:acme/orders-service#9'],
  });
  await mk('E2', { title: 'Paginate orders', type: 'task', priority: 2, parent: ids.E, acceptance: UNVERIFIED });
  // E5: claimed, criteria written, not approved: the spec waits for you.
  await mk('E5', { title: 'Filter orders', type: 'task', priority: 2, parent: ids.E, description: STORY, acceptance: UNVERIFIED });
  // E8: claimed, free-text criteria, no parent: in Specify but not ready for approval.
  await mk('E8', { title: 'Loose spec', type: 'task', priority: 3, description: STORY, acceptance: 'orders feel fast', labels: ['repo:orders-service', 'context:docs', 'context:lib'] });
  // E6: approved, not verified: Build. E7: the same but blocked, so held.
  await mk('E6', { title: 'Sort orders', type: 'task', priority: 2, parent: ids.E, acceptance: UNVERIFIED, labels: ['area:api'] });
  await mk('E7', { title: 'Export orders', type: 'task', priority: 2, parent: ids.E, acceptance: UNVERIFIED });
  await mk('X', { title: 'Related thing', type: 'task', priority: 3 });
  await mk('Y', { title: 'Found while building', type: 'bug', priority: 2 });
  await mk('MLATE', { title: 'v1.1', type: 'milestone', priority: 2 });
  await mk('MVP', { title: 'MVP', type: 'milestone', priority: 2, due: '2027-01-15' });
  await bd(['update', ids.E5, `--add-label=milestone:${ids.MVP}`]);
  await bd(['update', ids.E4, `--add-label=milestone:${ids.MLATE}`]);
  await bd(['update', ids.E2, '--add-label=milestone:t-gone']);
  await mk('E3', { title: 'Old orders cleanup', type: 'chore', priority: 2, parent: ids.E });
  await beads.close(ids.E3, 'done');
  for (const k of ['E1', 'E4', 'E5', 'E6', 'E7', 'E8']) await beads.claim(ids[k]);
  for (const k of ['E1', 'E4', 'E6', 'E7']) await approved(ids[k]);
  await beads.note(ids.E1, `criteria ${criteriaHash(VERIFIED)}`);
  await beads.note(ids.E4, 'criteria deadbeef');
  await bd(['update', ids.E7, '--status', 'blocked']);
  await bd(['dep', 'add', ids.E2, ids.E1]);
  await bd(['dep', 'add', ids.E2, ids.E3]);
  await bd(['dep', 'add', ids.X, ids.E1, '--type', 'related']);
  await bd(['dep', 'add', ids.Y, ids.E1, '--type', 'discovered-from']);
  // `bd dep relate` stores `relates-to`, one row each way: X and Y are related once, not twice.
  await bd(['dep', 'relate', ids.X, ids.Y]);
});

after(async () => {
  if (server) await new Promise<void>((r) => server.close(() => r()));
  if (ws) rmSync(ws, { recursive: true, force: true });
});

test('board: stages, readiness and blockers derive from labels, notes and criteria without Gitea', { skip }, async () => {
  const ctx = ctxWith();
  assert.equal(ctx.config.giteaUrl, undefined);
  const { cards, wip } = await new Model(ctx).board();
  const byId = new Map(cards.map((c) => [c.id, c]));
  assert.ok(!byId.has(ids.E), 'epic excluded');
  assert.ok(cards.every((c) => c.type !== 'gate' && c.type !== 'epic'));
  const e1 = byId.get(ids.E1)!;
  assert.equal(e1.stage, 'review', 'a pr: label means an open PR');
  assert.equal(e1.ciUnknown, true, 'no forge answer: CI unknown');
  assert.deepEqual(e1.pr, { owner: 'acme', repo: 'orders-service', number: 7 }, 'from the label, no url');
  assert.equal(e1.branch, STREAM_BRANCH);
  assert.equal(e1.repo, 'orders-service');
  assert.equal(e1.parent, ids.E);
  assert.equal(e1.live, false);
  assert.equal(e1.held, false);
  assert.equal(e1.awaitingApproval, false);
  assert.equal(e1.status, 'in_progress');
  assert.equal(e1.ready, false, 'in progress, not ready (bd ready semantics)');
  assert.ok(!('awaitingClose' in e1) && !('awaitingGate' in e1));
  const e5 = byId.get(ids.E5)!;
  assert.equal(e5.stage, 'specify');
  assert.equal(e5.awaitingApproval, true, 'specify, and the spec meets the approval rules');
  assert.equal(e5.pr, undefined);
  assert.equal(e5.branch, undefined);
  assert.deepEqual(e5.context, []);
  const e8 = byId.get(ids.E8)!;
  assert.equal(e8.stage, 'specify');
  assert.equal(e8.awaitingApproval, false, 'free-text criteria do not meet the approval rules');
  assert.equal(e8.repo, 'orders-service');
  assert.deepEqual(e8.context, ['docs', 'lib']);
  assert.deepEqual(e8.labels, [], 'context: labels show in their own field');
  assert.equal(byId.get(ids.E6)!.stage, 'build');
  assert.equal(byId.get(ids.E6)!.awaitingApproval, false);
  const e7 = byId.get(ids.E7)!;
  assert.equal(e7.stage, 'build');
  assert.equal(e7.held, true, 'blocked keeps its stage but is held');
  assert.equal(byId.get(ids.E3)!.stage, 'done');
  const e2 = byId.get(ids.E2)!;
  assert.equal(e2.ready, false);
  assert.deepEqual(e2.blockedBy, [ids.E1]);
  assert.equal(e2.stage, 'backlog');
  assert.equal(e2.awaitingApproval, false, 'backlog is not specify');
  assert.equal(byId.get(ids.X)!.ready, true);
  assert.deepEqual(wip, { build: 1, review: 2, limits: { build: 3, review: 3 }, mode: 'warn' }, 'held E7 does not count');
});

test('detail: relations, criteria, approval, comments, command', { skip }, async () => {
  const ctx = ctxWith();
  const m = new Model(ctx);
  await new Beads(tracker).comment(ids.E1, 'looks good');
  const d = await m.detail(ids.E1);
  assert.equal(d.relations.parent, ids.E);
  assert.deepEqual(d.relations.blocks, [ids.E2]);
  assert.deepEqual(d.relations.blockedBy, []);
  assert.deepEqual(d.relations.related, [ids.X]);
  assert.deepEqual(d.relations.spawned, [ids.Y]);
  assert.deepEqual(d.relations.children, []);
  assert.equal(d.specFormat, 'gwt', 'default for a feature');
  assert.ok(d.labels.includes('repo:orders-service'));
  assert.ok(!('gates' in d));
  assert.deepEqual(d.criteria, [{ text: 'Orders arrive in order', ticked: true, check: 'node --test', evidence: 'node --test passed' }]);
  assert.equal(d.planApprovedAt, '2026-11-01T10:00:00.000Z');
  assert.equal(d.criteriaChanged, false, 'baseline matches');
  assert.equal(d.description, STORY);
  assert.equal(d.wipWarning, undefined, 'already approved');
  assert.ok(d.comments.some((c) => c.text === 'looks good'));
  assert.equal(d.command, `strand work ${ids.E1}`);

  assert.equal((await m.detail(ids.E4)).criteriaChanged, true, 'baseline differs from the criteria text');
  const e5 = await m.detail(ids.E5);
  assert.equal(e5.planApprovedAt, undefined);
  assert.equal(e5.criteriaChanged, false, 'no baseline yet');
  assert.equal(e5.criteria.length, 1);
  assert.equal(e5.criteria[0].ticked, false);
  assert.deepEqual(e5.specProblems, []);
  const e8 = await m.detail(ids.E8);
  assert.deepEqual(e8.specProblems, ['Write 1 criterion in this form: - [ ] <text> (check: <command>)']);
  assert.deepEqual(e8.context, ['docs', 'lib']);
  assert.deepEqual((await m.detail(ids.E2)).specProblems, ['Write the story in this form: As <role>, I want ..., so that ...']);

  const x = await m.detail(ids.X);
  assert.deepEqual(x.relations.related, [ids.E1, ids.Y].sort());
  const y = await m.detail(ids.Y);
  assert.deepEqual(y.relations.discoveredFrom, [ids.E1]);
  assert.deepEqual(y.relations.related, [ids.X]);
  const e2 = await m.detail(ids.E2);
  assert.deepEqual(e2.relations.blockedBy, [ids.E1], 'closed blocker E3 left out, same rule as the card');
  assert.deepEqual(e2.relations.blockers, [ids.E1, ids.E3].sort(), 'every blocker, open or closed, for the Relations dialog');
  assert.deepEqual(e2.blockedBy, [ids.E1]);
  const e = await m.detail(ids.E);
  assert.deepEqual(e.relations.children, [ids.E1, ids.E2, ids.E3, ids.E4, ids.E5, ids.E6, ids.E7].sort());
});

test('cards carry labels without repo:, branch: and pr:, updatedAt and createdAt; detail carries version, acceptance and editable', { skip }, async () => {
  const m = new Model(ctxWith());
  const { cards } = await m.board();
  const byId = new Map(cards.map((c) => [c.id, c]));
  assert.deepEqual(byId.get(ids.E1)!.labels, [], 'repo, branch and pr labels are left out');
  assert.deepEqual(byId.get(ids.E6)!.labels, ['area:api']);
  assert.deepEqual(byId.get(ids.E2)!.labels, []);
  for (const c of cards) assert.match(c.updatedAt ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, c.id);
  const made = new Map((await new Beads(tracker).listAll()).map((b) => [b.id, b.created_at]));
  for (const c of cards) {
    assert.match(c.createdAt ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, c.id);
    assert.equal(c.createdAt, made.get(c.id), c.id);
  }
  const d = await m.detail(ids.E6);
  assert.match(d.version, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ:[0-9a-f]{12}$/);
  assert.equal(d.version, beadVersion(await new Beads(tracker).show(ids.E6)));
  assert.ok(d.version.startsWith(`${byId.get(ids.E6)!.updatedAt}:`));
  assert.equal(d.acceptance, UNVERIFIED);
  assert.equal(d.editable, true);
  assert.deepEqual(d.labels, ['area:api'], 'the detail keeps every label');
  const dE1 = await m.detail(ids.E1);
  assert.ok(dE1.labels.includes('repo:orders-service'));
  assert.equal((await m.detail(ids.E3)).editable, false, 'a closed bead is not editable');
});

test('detail: wipWarning appears for an unapproved bead only when approval would hit a limit', { skip }, async () => {
  const base = ctxWith();
  const tight = { ...base, config: { ...base.config, wip: { build: 3, review: 2, mode: 'warn' as const } } };
  const m = new Model(tight);
  assert.equal((await m.detail(ids.E5)).wipWarning, 'Review is at its WIP limit (2/2).');
  assert.equal((await m.detail(ids.E1)).wipWarning, undefined, 'approved beads show no warning');
  assert.equal((await new Model(base).detail(ids.E5)).wipWarning, undefined, 'room under the default limits');
});

test('detail: unknown id rejects with NOT_FOUND', { skip }, async () => {
  const m = new Model(ctxWith());
  await assert.rejects(m.detail('t-nope'), (e: Error & { code?: string }) => {
    assert.equal(e.message, 'Bead t-nope was not found. It may be deleted, or the id is wrong.');
    assert.equal(e.code, 'NOT_FOUND');
    return true;
  });
});

test('detail: artefacts and sessions from a plain (non-git) artefacts folder', { skip }, async () => {
  const root = join(tracker, 'artefacts', ids.X);
  mkdirSync(join(root, 'scratch'), { recursive: true });
  mkdirSync(join(root, 'sessions'), { recursive: true });
  const files: Record<string, string> = {
    'report.html': '<p>hi</p>',
    'shot.PNG': 'png',
    'clip.mp4': 'mp4',
    'spec.pdf': 'pdf',
    'diagram.svg': '<svg/>',
    'notes.txt': 'txt',
    'scratch/try.webp': 'w',
    'scratch/run.mov': 'm',
    'sessions/abc.jsonl.gz': 'gz',
  };
  for (const [p, body] of Object.entries(files)) writeFileSync(join(root, p), body);
  recordStart(tracker, { sessionId: 's-1', beadId: ids.X });

  const d = await new Model(ctxWith()).detail(ids.X);
  const kinds = (l: { name: string; kind: string }[]) => Object.fromEntries(l.map((f) => [f.name, f.kind]));
  assert.deepEqual(kinds(d.artefacts.kept), {
    'clip.mp4': 'video',
    'diagram.svg': 'svg',
    'notes.txt': 'other',
    'report.html': 'html',
    'shot.PNG': 'image',
    'spec.pdf': 'pdf',
  });
  assert.deepEqual(kinds(d.artefacts.scratch), { 'run.mov': 'video', 'try.webp': 'image' });
  assert.deepEqual(kinds(d.artefacts.transcripts), { 'abc.jsonl.gz': 'transcript' });
  const html = d.artefacts.kept.find((f) => f.name === 'report.html')!;
  assert.equal(html.relPath, 'report.html');
  assert.equal(html.size, 9);
  assert.equal(d.artefacts.scratch.find((f) => f.name === 'try.webp')!.relPath, 'scratch/try.webp');
  assert.deepEqual(d.sessions.map((s) => s.sessionId), ['s-1']);
  assert.equal(d.live, true);

  const none = await new Model(ctxWith()).detail(ids.Y);
  assert.deepEqual(none.artefacts, { kept: [], scratch: [], transcripts: [] });
});

test('needsYou: an open bead with a live session that waits; not an ended session, not a closed bead', { skip }, async () => {
  const startedAt = '2026-11-25T10:00:00.000Z';
  const needsYou = '2026-11-25T10:05:00.000Z';
  writeEntry(tracker, { sessionId: 'n-wait', beadId: ids.Y, startedAt, needsYou });
  writeEntry(tracker, { sessionId: 'n-busy2', beadId: ids.Y, startedAt });
  writeEntry(tracker, { sessionId: 'n-busy', beadId: ids.E6, startedAt });
  writeEntry(tracker, { sessionId: 'n-closed', beadId: ids.E3, startedAt, needsYou });
  writeEntry(tracker, { sessionId: 'n-ended', beadId: ids.E2, startedAt, endedAt: '2026-11-25T10:06:00.000Z', needsYou });
  try {
    const ctx = ctxWith();
    const model = new Model(ctx);
    const byId = new Map((await model.board()).cards.map((c) => [c.id, c]));
    const flags = (id: string) => [byId.get(id)!.live, byId.get(id)!.needsYou];
    assert.deepEqual(flags(ids.Y), [true, true], 'one of its live sessions waits');
    assert.deepEqual(flags(ids.E6), [true, false], 'live and working');
    assert.deepEqual(flags(ids.E2), [false, false], 'the session ended');
    assert.equal(byId.get(ids.E1)!.needsYou, false, 'no session');
    assert.equal((await model.detail(ids.Y)).needsYou, true);
    const closed = await model.detail(ids.E3);
    assert.deepEqual([closed.live, closed.needsYou], [true, false], 'a closed bead never needs you');
    assert.equal(ctx.beads.calls.listAll, 1, 'from the one refresh');
  } finally {
    for (const sessionId of ['n-wait', 'n-busy2', 'n-busy', 'n-closed']) recordEnd(tracker, { sessionId });
  }
});

test('epics: counts and child cards', { skip }, async () => {
  const epics = await new Model(ctxWith()).epics();
  assert.equal(epics.length, 1);
  assert.equal(epics[0].id, ids.E);
  assert.equal(epics[0].title, 'Orders epic');
  assert.deepEqual(epics[0].counts, { closed: 1, inProgress: 4, ready: 0, blocked: 2 });
  assert.deepEqual(epics[0].children.map((c) => c.id).sort(), [ids.E1, ids.E2, ids.E3, ids.E4, ids.E5, ids.E6, ids.E7].sort());
});

test('Gitea configured: forge answers replace the label facts; a failed refresh does not disable Gitea', { skip }, async () => {
  const ctx = ctxWith({ STRAND_GITEA_URL: giteaUrl, STRAND_GITEA_TOKEN: 'test-token' });
  let t = 0;
  const m = new Model(ctx, { now: () => t });

  failNextGitea = true;
  const first = await m.board();
  const f1 = first.cards.find((c) => c.id === ids.E1)!;
  assert.equal(f1.stage, 'review', 'Gitea error: the pr: label still means an open PR');
  assert.equal(f1.ciUnknown, true);
  assert.equal(f1.pr?.url, undefined);

  m.invalidate();
  const second = await m.board();
  const e1 = second.cards.find((c) => c.id === ids.E1)!;
  assert.equal(e1.stage, 'review');
  assert.equal(e1.ciUnknown, false, 'the forge reported CI');
  assert.deepEqual(e1.pr, { owner: 'acme', repo: 'orders-service', number: 7, url: 'http://x/pr/7' });
  const e4 = second.cards.find((c) => c.id === ids.E4)!;
  assert.equal(e4.stage, 'verify', 'the forge says PR 9 was closed unmerged');
  assert.equal(e4.pr?.url, 'http://x/pr/9');
  assert.equal(second.cards.find((c) => c.id === ids.E6)!.pr, undefined, 'no pr: label, no forge call');
  assert.deepEqual(second.wip, { build: 1, review: 1, limits: { build: 3, review: 3 }, mode: 'warn' });
  assert.deepEqual(second.cards.filter((c) => c.stage === 'review' || c.awaitingApproval).map((c) => [c.id, c.stage]).sort(), [[ids.E1, 'review'], [ids.E5, 'specify']].sort());

  const hits = giteaHits;
  t += 1000;
  await m.board();
  assert.equal(giteaHits, hits, 'PR facts are cached within the TTL');
});

test('strand brief: its shape, from one bd list', { skip }, async () => {
  const ctx = ctxWith();
  const b = await collectBrief(ctx);
  const byId = (a: { id: string }, c: { id: string }) => a.id.localeCompare(c.id);
  assert.deepEqual(
    [...b.waiting].sort(byId),
    [
      { id: ids.E1, title: 'Stream orders', action: 'review' },
      { id: ids.E4, title: 'Retire old orders', action: 'review' },
      { id: ids.E5, title: 'Filter orders', action: 'approve spec' },
    ].sort(byId),
  );
  assert.ok(b.waiting.every((w) => !('gate' in w)));
  assert.deepEqual(b.blocked.filter((x) => x.id === ids.E2), [{ id: ids.E2, title: 'Paginate orders', blockers: [ids.E1] }]);
  assert.ok(b.ready.some((r) => r.id === ids.X && r.priority === 3));
  assert.ok(!b.ready.some((r) => [ids.E, ids.E1, ids.E2, ids.E3].includes(r.id)));
  assert.deepEqual(b.wip, { build: { count: 1, limit: 3 }, review: { count: 2, limit: 3 } });
  assert.ok(b.sessions.some((s) => s.sessionId === 's-1' && s.beadId === ids.X));
  assert.deepEqual(ctx.beads.calls, { listAll: 1 }, 'one list, and no call per bead');
});

test('strand brief: a full WIP limit comes back as wip.warning', { skip }, async () => {
  const base = ctxWith();
  const tight = { ...base, config: { ...base.config, wip: { build: 1, review: 2, mode: 'warn' as const } } };
  const b = await collectBrief(tight);
  assert.equal(b.wip.warning, 'Review is at its WIP limit (2/2).');
});

test('bd unavailable: board rejects with "Beads had a problem. Try again."', { skip }, async () => {
  const empty = tmpDir('strand-nobd-');
  try {
    for (const dir of [join(empty, 'missing'), empty]) {
      const ctx = ctxWith();
      const m = new Model({ ...ctx, beads: new Beads(dir) });
      await assert.rejects(m.board(), (e: Error) => {
        assert.match(e.message, /^Beads had a problem\. Try again\. /);
        return true;
      });
    }
  } finally {
    rmSync(empty, { recursive: true, force: true });
  }
});

test('performance: 300 beads cost one bd list per refresh, none within the TTL', { skip }, async () => {
  const md = Array.from({ length: 300 }, (_, i) => `## Bulk ${i}\n\n### Type\ntask\n`).join('\n');
  const file = join(ws, 'bulk.md');
  writeFileSync(file, md);
  await bd(['create', '-f', file]);

  const ctx = ctxWith();
  let t = 0;
  const m = new Model(ctx, { ttlMs: 15_000, now: () => t });
  const started = Date.now();
  const { cards } = await m.board();
  assert.ok(cards.length >= 305, `got ${cards.length} cards`);
  assert.deepEqual(ctx.beads.calls, { listAll: 1 });
  assert.ok(Date.now() - started < 5000, 'board over 300 beads is fast');

  t += 14_000;
  await m.board();
  await m.epics();
  await m.milestones();
  assert.equal(ctx.beads.total(), 1, 'no bd calls within the TTL');

  t += 2_000;
  await m.board();
  assert.deepEqual(ctx.beads.calls, { listAll: 2 });

  m.invalidate();
  await Promise.all([m.board(), m.board()]);
  assert.deepEqual(ctx.beads.calls, { listAll: 3 }, 'concurrent refreshes coalesce');
});

test('invalidate during an in-flight refresh: the stale result is not cached and later callers re-read', { skip }, async () => {
  const ctx = ctxWith();
  const m = new Model(ctx, { now: () => 0 });
  let release!: () => void;
  ctx.beads.hold = new Promise<void>((r) => (release = r));
  const first = m.board();
  while (!ctx.beads.calls.listAll) await new Promise((r) => setTimeout(r, 5));
  m.invalidate(); // a write lands while the first refresh is still reading
  const second = m.board();
  ctx.beads.hold = undefined;
  release();
  await Promise.all([first, second]);
  assert.equal(ctx.beads.calls.listAll, 2, 'the caller after invalidate started its own refresh');
  await m.board();
  assert.equal(ctx.beads.calls.listAll, 2, 'the post-invalidate snapshot is cached');
});

test('detail: repeated unknown ids within 1 s make no bd calls; an older snapshot is re-read once', { skip }, async () => {
  const ctx = ctxWith();
  let t = 0;
  const m = new Model(ctx, { now: () => t });
  await m.board();
  assert.equal(ctx.beads.total(), 1);
  t = 500;
  for (let i = 0; i < 3; i++) await assert.rejects(m.detail(`t-junk${i}`), { code: 'NOT_FOUND' });
  assert.equal(ctx.beads.total(), 1, 'fresh snapshot: no re-read');
  t = 2_000;
  await assert.rejects(m.detail('t-junk'), { code: 'NOT_FOUND' });
  assert.deepEqual(ctx.beads.calls, { listAll: 2 }, 'older snapshot: one re-read');
  t = 2_500;
  await assert.rejects(m.detail('t-junk'), { code: 'NOT_FOUND' });
  await m.board();
  assert.deepEqual(ctx.beads.calls, { listAll: 2 }, 're-read snapshot kept for everyone');
});

/** Beads that returns canned rows without running bd. */
class FakeBeads extends Beads {
  rows: ListedBead[];
  constructor(dir: string, rows: ListedBead[]) {
    super(dir);
    this.rows = rows;
  }
  override async listAll() {
    return this.rows;
  }
}

const row = (id: string, extra: Partial<ListedBead> = {}): ListedBead => ({
  id,
  title: id,
  status: 'open',
  priority: 2,
  issue_type: 'task',
  labels: [],
  dependencies: [],
  ...extra,
});

test('resilient refresh: a malformed bead falls back to backlog with one warning; bad session index is empty', { skip }, async () => {
  const dir = tmpDir('strand-fake-');
  try {
    mkdirSync(join(dir, '.strand'));
    writeFileSync(join(dir, '.strand', 'sessions'), 'not a directory');
    const errs: string[] = [];
    const base = ctxWith();
    const rows = [
      row('f-good', { status: 'in_progress' }),
      row('f-bad', { notes: 42 as unknown as string }),
      row('f-odd', { labels: 'repo:x' as unknown as string[], dependencies: 'nope' as unknown as ListedBead['dependencies'] }),
    ];
    const ctx: Ctx = {
      ...base,
      config: { ...base.config, trackerDir: dir },
      beads: new FakeBeads(dir, rows),
      err: (l) => errs.push(l),
    };
    const { cards } = await new Model(ctx).board();
    const stage = Object.fromEntries(cards.map((c) => [c.id, c.stage]));
    assert.deepEqual(stage, { 'f-bad': 'backlog', 'f-good': 'specify', 'f-odd': 'backlog' });
    assert.equal(errs.filter((e) => e.includes('f-bad')).length, 1);
    assert.equal(errs.filter((e) => e.includes('session index')).length, 1);
    assert.ok(cards.every((c) => c.live === false));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Gitea lookups run at most 4 at a time and only for beads with a pr: label', { skip }, async () => {
  const base = ctxWith();
  const rows: ListedBead[] = [];
  for (let i = 0; i < 10; i++) {
    rows.push(
      row(`p-${i}`, {
        labels: ['repo:orders-service', `branch:ada/p-${i}`, `pr:acme/orders-service#${i + 1}`],
        notes: 'plan-approved 2026-11-01T10:00:00.000Z',
        acceptance_criteria: UNVERIFIED,
      }),
    );
  }
  rows.push(row('p-nopr', { labels: ['repo:orders-service', 'branch:ada/nopr'], notes: 'plan-approved 2026-11-01T10:00:00.000Z' }));
  let inFlight = 0;
  let maxInFlight = 0;
  let lookups = 0;
  const gitea = {
    async findPullForBranch() {
      lookups++;
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((r) => setTimeout(r, 30));
      inFlight--;
      return undefined;
    },
  } as unknown as Gitea;
  const ctx: Ctx = { ...base, gitea, beads: new FakeBeads(base.config.trackerDir, rows) };
  delete ctx.config.giteaUrl;
  const { cards } = await new Model(ctx).board();
  assert.equal(lookups, 10, 'only beads with a pr: label ask the forge');
  assert.ok(maxInFlight <= 4, `max in flight ${maxInFlight}`);
  assert.ok(maxInFlight > 1, 'lookups do run in parallel');
  assert.ok(cards.every((c) => c.stage === 'build'), 'no PR found: the label facts stand, criteria unverified');
});

test('a closed bead with a pr: label makes no forge call and keeps its label PR', { skip }, async () => {
  const base = ctxWith();
  const rows = [
    row('c-1', { status: 'closed', labels: ['repo:orders-service', 'branch:ada/c-1', 'pr:acme/orders-service#41'], notes: PR_DONE }),
    row('o-1', { labels: ['repo:orders-service', 'branch:ada/o-1', 'pr:acme/orders-service#42'], notes: PR_DONE }),
  ];
  const asked: string[] = [];
  const gitea = {
    async findPullForBranch(_o: string, _r: string, branch: string) {
      asked.push(branch);
      return undefined;
    },
  } as unknown as Gitea;
  const ctx: Ctx = { ...base, gitea, beads: new FakeBeads(base.config.trackerDir, rows) };
  delete ctx.config.giteaUrl;
  const { cards } = await new Model(ctx).board();
  assert.deepEqual(asked, ['ada/o-1']);
  const closed = cards.find((c) => c.id === 'c-1')!;
  assert.equal(closed.stage, 'done');
  assert.deepEqual(closed.pr, { owner: 'acme', repo: 'orders-service', number: 41 });
});

test('ready: children (and grandchildren) of a blocked epic are not ready, matching bd ready', { skip }, async () => {
  const ws2 = tmpDir('strand-ready-');
  try {
    const tr = join(ws2, 'tracker');
    mkdirSync(tr);
    await run('git', ['init', '-q'], { cwd: tr });
    const init = await runWith('bd', ['init', '--prefix', 'r'], { cwd: tr, env: bdEnv });
    assert.equal(init.code, 0, init.stderr);
    const beads = new Beads(tr);
    const a = (await beads.create({ title: 'Blocked epic', type: 'epic' })).id;
    const b = (await beads.create({ title: 'Blocking epic', type: 'epic' })).id;
    const a1 = (await beads.create({ title: 'Child of blocked', type: 'task', parent: a })).id;
    const a11 = (await beads.create({ title: 'Grandchild of blocked', type: 'task', parent: a1 })).id;
    const b1 = (await beads.create({ title: 'Child of blocking', type: 'task', parent: b })).id;
    const dep = await runWith('bd', ['dep', 'add', a, b], { cwd: tr, env: bdEnv });
    assert.equal(dep.code, 0, dep.stderr);

    const ctx = buildCtx({ ...env, STRAND_WORKSPACE: ws2 }, { out: () => {}, err: () => {} });
    const model = new Model({ ...ctx, beads: new Beads(tr) });
    const { cards } = await model.board();
    const byId = new Map(cards.map((c) => [c.id, c]));
    assert.equal(byId.get(a1)!.ready, false);
    assert.equal(byId.get(a11)!.ready, false);
    assert.equal(byId.get(b1)!.ready, true);

    const r = await runWith('bd', ['ready', '--limit', '0', '--json'], { cwd: tr, env: bdEnv });
    const bdReady = (JSON.parse(r.stdout) as { id: string; issue_type: string }[])
      .filter((x) => x.issue_type !== 'epic')
      .map((x) => x.id)
      .sort();
    assert.deepEqual(cards.filter((c) => c.ready).map((c) => c.id).sort(), bdReady);
    const epic = (await model.epics()).find((e) => e.id === a)!;
    assert.equal(epic.counts.ready, 0);
  } finally {
    rmSync(ws2, { recursive: true, force: true });
  }
});

test('a hung bd: the model rejects within its timeout with "Beads unavailable" and the next call retries', { skip }, async () => {
  const ctx = ctxWith();
  let hang = true;
  const slow = new (class extends CountingBeads {
    override async listAll() {
      if (hang) return new Promise<never>(() => {});
      return super.listAll();
    }
  })(ctx.config.trackerDir);
  const model = new Model({ ...ctx, beads: slow }, { bdTimeoutMs: 200 });
  const started = Date.now();
  await assert.rejects(model.board(), (e: Error) => {
    assert.equal(e.message, 'Beads had a problem. Try again. bd did not answer within 0.2 s.');
    return true;
  });
  assert.ok(Date.now() - started < 3000);
  hang = false;
  // a real bd call takes 300 to 500 ms on Windows, longer than the 200 ms used to provoke the timeout
  (model as unknown as { bdTimeoutMs: number }).bdTimeoutMs = 10000;
  const { cards } = await model.board();
  assert.ok(cards.length > 0);
});

const PR_DONE = 'plan-approved 2026-11-01T10:00:00.000Z';

test('origin lookups: one per repo folder per refresh, however many PR beads', { skip }, async () => {
  const base = ctxWith();
  for (const r of ['repo-a', 'repo-b']) mkdirSync(join(base.config.workspaceRoot, r), { recursive: true });
  const rows: ListedBead[] = [];
  for (const r of ['repo-a', 'repo-b']) {
    for (let i = 0; i < 4; i++) {
      rows.push(row(`${r}-${i}`, { labels: [`repo:${r}`, `branch:ada/${r}-${i}`, `pr:acme/${r}#${i + 1}`], notes: PR_DONE }));
    }
  }
  const asked: string[] = [];
  const gitea = { async findPullForBranch() { return undefined; } } as unknown as Gitea;
  const ctx: Ctx = { ...base, gitea, beads: new FakeBeads(base.config.trackerDir, rows) };
  delete ctx.config.giteaUrl;
  const m = new Model(ctx, {
    now: () => 0,
    originOf: async (dir) => {
      asked.push(dir);
      return { owner: 'acme', repo: 'x' };
    },
  });
  await m.board();
  assert.equal(asked.length, 2, `asked ${asked.join(', ')}`);
  assert.equal(new Set(asked).size, 2);
  m.invalidate();
  await m.board();
  assert.equal(asked.length, 4, 'a new refresh asks again');
});

test('partial forge failure: pull found but CI lookup throws keeps the pull request, with unknown CI', { skip }, async () => {
  const base = ctxWith();
  mkdirSync(join(base.config.workspaceRoot, 'repo-a'), { recursive: true });
  const rows = [row('pf-1', { labels: ['repo:repo-a', 'branch:ada/pf', 'pr:acme/repo-a#5'], notes: PR_DONE })];
  const gitea = {
    name: 'Gitea',
    async findPullForBranch() {
      return { number: 5, state: 'open', merged: false, headSha: 'abc', headRef: 'ada/pf', url: 'http://x/pr/5' };
    },
    async checks() {
      throw new Error('ci down');
    },
  } as unknown as Gitea;
  const errs: string[] = [];
  const ctx: Ctx = { ...base, gitea, beads: new FakeBeads(base.config.trackerDir, rows), err: (l) => errs.push(l) };
  delete ctx.config.giteaUrl;
  const { cards } = await new Model(ctx, { originOf: async () => ({ owner: 'acme', repo: 'repo-a' }) }).board();
  const c = cards[0];
  assert.equal(c.ciUnknown, true);
  assert.deepEqual(c.pr, { owner: 'acme', repo: 'repo-a', number: 5, url: 'http://x/pr/5' });
  assert.equal(c.stage, 'build', 'an open PR, criteria unverified');
  assert.deepEqual(errs, ['strand: Gitea: a pull request or its checks cannot be read: ci down']);
});

const ci = (state: Checks['state']): Checks => ({ state, failed: [], done: true });

/** Rows from memory, and a record of every close. */
class ClosingBeads extends FakeBeads {
  closed: { id: string; reason: string }[] = [];
  failClose = false;
  override async close(id: string, reason: string) {
    if (this.failClose) throw new Error('bd is down');
    this.closed.push({ id, reason });
  }
}

function mergedSetup(label: string, pull: { number: number; merged: boolean }, origin = { owner: 'acme', repo: 'repo-a' }) {
  const base = ctxWith();
  mkdirSync(join(base.config.workspaceRoot, 'repo-a'), { recursive: true });
  const rows = [row('mg-1', { status: 'in_progress', labels: ['repo:repo-a', 'branch:ada/mg', label], notes: PR_DONE, acceptance_criteria: VERIFIED })];
  const gitea = {
    async findPullForBranch() {
      return { ...pull, state: pull.merged ? 'closed' : 'open', headSha: 'abc', headRef: 'ada/mg', url: 'http://x/pr' };
    },
    async checks() {
      return ci('success');
    },
  } as unknown as Gitea;
  const beads = new ClosingBeads(base.config.trackerDir, rows);
  const errs: string[] = [];
  const ctx: Ctx = { ...base, gitea, beads, err: (l) => errs.push(l) };
  delete ctx.config.giteaUrl;
  const asked = { n: 0 };
  const m = new Model(ctx, { now: () => 0, originOf: async () => origin });
  const listAll = beads.listAll.bind(beads);
  beads.listAll = async () => {
    asked.n++;
    return listAll();
  };
  return { m, beads, errs, asked };
}

test('close on merge: the PR of the bead label merged on the forge closes the bead', { skip }, async () => {
  const { m, beads, asked } = mergedSetup('pr:acme/repo-a#5', { number: 5, merged: true });
  const { cards } = await m.board();
  assert.deepEqual(beads.closed, [{ id: 'mg-1', reason: 'Merged as acme/repo-a#5' }]);
  assert.equal(cards[0].stage, 'done');
  assert.equal(cards[0].status, 'closed');
  assert.equal(cards[0].needsYou, false);
  const before = asked.n;
  await m.board();
  assert.equal(asked.n, before + 1, 'the snapshot of a refresh that closed a bead is not cached');
});

test('close on merge: an open PR closes nothing', { skip }, async () => {
  const { m, beads } = mergedSetup('pr:acme/repo-a#5', { number: 5, merged: false });
  const { cards } = await m.board();
  assert.deepEqual(beads.closed, []);
  assert.equal(cards[0].stage, 'review');
});

test('close on merge: a merged PR with another number than the label closes nothing', { skip }, async () => {
  const { m, beads } = mergedSetup('pr:acme/repo-a#5', { number: 4, merged: true });
  const { cards } = await m.board();
  assert.deepEqual(beads.closed, [], 'an older PR from a reused branch name is not this bead');
  assert.notEqual(cards[0].stage, 'done');
});

test('close on merge: a label for another repo than the origin closes nothing', { skip }, async () => {
  const { m, beads } = mergedSetup('pr:acme/other#5', { number: 5, merged: true });
  await m.board();
  assert.deepEqual(beads.closed, []);
});

test('close on merge: a failed close warns once and leaves the bead in review', { skip }, async () => {
  const { m, beads, errs } = mergedSetup('pr:acme/repo-a#5', { number: 5, merged: true });
  beads.failClose = true;
  const { cards } = await m.board();
  assert.equal(cards[0].stage, 'review');
  assert.equal(cards[0].status, 'in_progress');
  assert.equal(errs.filter((e) => e.includes('cannot close mg-1')).length, 1);
});

/** A model whose beads sit in a repo on `host`, with fake Gitea and GitHub forges that record every call. */
function forgeSetup(
  labels: string[][],
  o: { host: string; github: Partial<Forge>; status?: string; giteaUrl?: string; originOf?: (dir: string) => Promise<never> },
) {
  const base = ctxWith();
  mkdirSync(join(base.config.workspaceRoot, 'app'), { recursive: true });
  const rows = labels.map((l, i) =>
    row(`gh-${i + 1}`, { status: o.status ?? 'in_progress', labels: ['repo:app', `branch:ada/gh-${i + 1}`, ...l], notes: PR_DONE, acceptance_criteria: VERIFIED }),
  );
  const calls = { gitea: 0, github: 0 };
  const count = (k: 'gitea' | 'github', f: Partial<Forge>): Forge =>
    Object.fromEntries(
      Object.entries(f).map(([name, fn]) => [name, typeof fn === 'function' ? (...a: unknown[]) => (calls[k]++, (fn as (...x: unknown[]) => unknown)(...a)) : fn]),
    ) as unknown as Forge;
  const gitea = count('gitea', {
    name: 'Gitea',
    async findPullForBranch() {
      return undefined;
    },
    async checks() {
      return ci('none');
    },
  });
  const github = count('github', { name: 'GitHub', ...o.github });
  const beads = new ClosingBeads(base.config.trackerDir, rows);
  const errs: string[] = [];
  const ctx: Ctx = { ...base, gitea: gitea as unknown as Gitea, beads, err: (l) => errs.push(l) };
  delete ctx.config.giteaUrl;
  if (o.giteaUrl) {
    // A configured Gitea on another host. The model makes its own client from the token, never the keychain.
    ctx.config.giteaUrl = o.giteaUrl;
    ctx.env = { ...ctx.env, STRAND_GITEA_TOKEN: 'tok' };
  }
  const m = new Model(ctx, { now: () => 0, originOf: o.originOf ?? (async () => ({ owner: 'acme', repo: 'app', host: o.host })), github: () => github });
  return { m, ctx, beads, errs, calls };
}

const ghPull = (number: number, merged: boolean) => ({
  number,
  state: merged ? ('closed' as const) : ('open' as const),
  merged,
  headSha: 'abc',
  headRef: 'ada/gh-1',
  url: `https://github.com/acme/app/pull/${number}`,
});

test("a GitHub PR's state and CI reach the card", { skip }, async () => {
  const { m, calls } = forgeSetup([['pr:acme/app#4']], {
    host: 'github.com',
    github: { findPullForBranch: async () => ghPull(4, false), checks: async () => ci('failure') },
  });
  const { cards } = await m.board();
  assert.equal(cards[0].pr?.url, 'https://github.com/acme/app/pull/4');
  assert.equal(cards[0].ciUnknown, false);
  assert.equal(cards[0].stage, 'verify', 'an open PR with failing CI stays in verify');
  assert.equal(calls.gitea, 0, 'Gitea is not asked about a github.com repo');
  assert.ok(calls.github >= 2, 'GitHub was asked for the PR and its CI');
});

test('a bead whose GitHub PR merged is closed', { skip }, async () => {
  const { m, beads } = forgeSetup([['pr:acme/app#4']], { host: 'github.com', github: { findPullForBranch: async () => ghPull(4, true), checks: async () => ci('success') } });
  const { cards } = await m.board();
  assert.deepEqual(beads.closed, [{ id: 'gh-1', reason: 'Merged as acme/app#4' }]);
  assert.equal(cards[0].stage, 'done');
});

test('a merged GitHub PR with another number does not close the bead', { skip }, async () => {
  const { m, beads } = forgeSetup([['pr:acme/app#4']], { host: 'github.com', github: { findPullForBranch: async () => ghPull(2, true), checks: async () => ci('success') } });
  await m.board();
  assert.deepEqual(beads.closed, []);
});

test('a GitHub outage warns once and keeps local facts', { skip }, async () => {
  const down = async () => {
    throw new Error('The GitHub CLI is not signed in. Run gh auth login.');
  };
  const { m, errs } = forgeSetup([['pr:acme/app#4'], ['pr:acme/app#5']], { host: 'github.com', github: { findPullForBranch: down, checks: down } });
  const { cards } = await m.board();
  assert.equal(errs.length, 1, errs.join('\n'));
  assert.match(errs[0]!, /^strand: GitHub unavailable: The GitHub CLI is not signed in\. Run gh auth login\.$/);
  for (const c of cards) assert.equal(c.ciUnknown, true);
});

test('a failure before a forge is picked does not name Gitea', { skip }, async () => {
  const { m, errs, calls } = forgeSetup([['pr:acme/app#4']], {
    host: 'github.com',
    github: { findPullForBranch: async () => ghPull(4, false), checks: async () => ci('success') },
    originOf: async () => {
      throw new Error('git remote get-url failed');
    },
  });
  await m.board();
  assert.deepEqual(calls, { gitea: 0, github: 0 });
  assert.deepEqual(errs, ['strand: forge unavailable: git remote get-url failed']);
});

test('a bead on an unsupported host makes no forge call', { skip }, async () => {
  const { m, calls, errs } = forgeSetup([['pr:acme/app#4']], { host: 'review.example.org', giteaUrl: 'http://127.0.0.1:9', github: { findPullForBranch: async () => ghPull(4, false), checks: async () => ci('success') } });
  const { cards } = await m.board();
  assert.deepEqual(calls, { gitea: 0, github: 0 });
  assert.deepEqual(errs, [], 'the configured Gitea was not asked either');
  assert.deepEqual(cards[0].pr, { owner: 'acme', repo: 'app', number: 4 });
});

test('AT-2 cards carry their milestone, milestone beads are not cards, and the board lists milestones in order', { skip }, async () => {
  const m = new Model(ctxWith());
  const board = await m.board();
  const byId = new Map(board.cards.map((c) => [c.id, c]));
  assert.equal(byId.get(ids.E5)!.milestone, ids.MVP);
  assert.equal(byId.get(ids.E4)!.milestone, ids.MLATE);
  assert.equal(byId.get(ids.E6)!.milestone, undefined);
  assert.ok(!byId.has(ids.MVP) && !byId.has(ids.MLATE), 'a milestone is not a card');
  assert.ok(!byId.get(ids.E5)!.labels.some((l) => l.startsWith('milestone:')), 'the card shows the milestone in its own field');
  assert.deepEqual(board.milestones, [
    { id: ids.MVP, title: 'MVP', status: 'open', priority: 2, due: '2027-01-15' },
    { id: ids.MLATE, title: 'v1.1', status: 'open', priority: 2 },
  ]);
  const ms = await m.milestones();
  assert.deepEqual(ms.map((x) => x.id), [ids.MVP, ids.MLATE]);
  assert.deepEqual(ms[0].children.map((c) => c.id), [ids.E5]);
  assert.equal(ms[0].counts.specify, 1);
  assert.deepEqual([ms[0].done, ms[0].total], [0, 1]);
  assert.equal((await m.epics()).length, 1, 'a milestone is not an epic. Choose an epic.');
  assert.equal((await m.detail(ids.E5)).milestoneTitle, 'MVP');
  assert.equal((await m.detail(ids.E6)).milestoneTitle, undefined);
  assert.ok(!(await collectBrief(ctxWith())).ready.some((r) => r.id === ids.MVP || r.id === ids.MLATE), 'a milestone is not ready work');
});

test('AT-3 AT-6 the start of every story, with its epic, from the same one read of the tracker', { skip }, async () => {
  const ctx = ctxWith();
  const m = new Model(ctx);
  await m.board();
  const starts = new Map((await m.starts()).map((x) => [x.id, x]));
  assert.deepEqual(ctx.beads.calls, { listAll: 1 });
  assert.deepEqual(starts.get(ids.E5), { id: ids.E5, title: 'Filter orders', story: STORY, epic: ids.E });
  assert.deepEqual(starts.get(ids.E8), { id: ids.E8, title: 'Loose spec', story: STORY }, 'no epic');
  // Epics and milestones have one too, and a bead with no story has none.
  assert.deepEqual(starts.get(ids.E), { id: ids.E, title: 'Orders epic' });
  assert.equal(starts.get(ids.MVP)!.title, 'MVP');
  const closed = (await m.board()).cards.filter((c) => c.status === 'closed');
  assert.ok(closed.length > 0 && closed.every((c) => starts.has(c.id)), 'closed ones too');
});

test('one story that cannot be read costs only its own text, and a story is cut again only when it changes', { skip }, async () => {
  const ctx = ctxWith();
  const errs: string[] = [];
  ctx.err = (l: string) => void errs.push(l);
  const real = await ctx.beads.listAll();
  let reads = 0;
  const bad = { slice: () => { reads++; throw new Error('odd'); }, trim: () => 'x' } as unknown as string;
  ctx.beads.listAll = async () => real.map((b) => (b.id === ids.E8 ? { ...b, description: bad } : b));
  const m = new Model(ctx);
  const starts = new Map((await m.starts()).map((x) => [x.id, x]));
  assert.deepEqual(starts.get(ids.E8), { id: ids.E8, title: 'Loose spec', story: '' });
  assert.equal(starts.get(ids.E5)!.story, STORY);
  assert.equal(errs.filter((e) => e.includes(ids.E8)).length, 1);
  const before = reads;
  m.invalidate();
  await m.starts();
  assert.equal(reads, before, 'the same text is not read again');
  real.find((b) => b.id === ids.E5)!.description = 'Another';
  m.invalidate();
  assert.equal((await m.starts()).find((x) => x.id === ids.E5)!.story, 'Another');
});

test('AT-2 AT-5 every view has the epic with its chosen colour; an unknown colour, two, or one on another bead is none', { skip }, async () => {
  const label = (id: string, ...a: string[]) => bd(['update', id, ...a]);
  const views = async () => {
    const m = new Model(ctxWith());
    const cards = (await m.board()).cards;
    return { card: cards.find((c) => c.id === ids.E5)!, epic: (await m.epics()).find((e) => e.id === ids.E)!, inMilestone: (await m.milestones())[0]!.children[0]!, detail: await m.detail(ids.E5), own: await m.detail(ids.E), loose: cards.find((c) => c.id === ids.E8)! };
  };
  try {
    await label(ids.E, '--add-label=colour:teal');
    await label(ids.E5, '--add-label=colour:red');
    const v = await views();
    const epic = { id: ids.E, title: 'Orders epic', colour: 'teal' };
    for (const c of [v.card, v.inMilestone, v.detail]) assert.deepEqual([c.epic, c.colour], [epic, undefined]);
    assert.deepEqual([v.epic.colour, v.own.colour, v.own.epic, v.loose.epic], ['teal', 'teal', undefined, undefined]);
    assert.deepEqual(v.card.labels, [], 'the colour is no label to filter by');
    await label(ids.E, '--add-label=colour:blue');
    const two = await views();
    assert.deepEqual([two.epic.colour, two.own.colour, two.card.epic], [undefined, undefined, { id: ids.E, title: 'Orders epic' }]);
    await label(ids.E, '--remove-label=colour:blue', '--remove-label=colour:teal', '--add-label=colour:mauve');
    assert.equal((await views()).epic.colour, undefined);
  } finally {
    await label(ids.E, '--remove-label=colour:mauve', '--remove-label=colour:teal', '--remove-label=colour:blue');
    await label(ids.E5, '--remove-label=colour:red');
  }
});

test('AT-3 a label naming a missing milestone means no milestone', { skip }, async () => {
  const { cards } = await new Model(ctxWith()).board();
  assert.equal(cards.find((c) => c.id === ids.E2)!.milestone, undefined);
});

test('AT-3 the news that waits is on the card and in the detail, until it is told or turned off', { skip }, async () => {
  const { m, ctx } = forgeSetup([['pr:acme/app#4']], { host: 'github.com', github: { findPullForBranch: async () => ghPull(4, false), checks: async () => ({ state: 'failure', failed: ['test'], done: true }) } });
  const { id } = (await m.board()).cards[0]!;
  assert.deepEqual((await m.pulls()).open.map((p) => [p.id, p.checks?.failed]), [[id, ['test']]]);
  assert.equal((await m.pulls()).over(id), false);
  assert.equal((await m.pulls()).gone('gone-1'), true);
  addNews(ctx.config.trackerDir, id, { pull: 'acme/app#4', checks: { sha: 'abc', names: ['test'], more: 0, since: '2026-11-25T10:00:00.000Z', done: true } });
  const news = async () => (await m.board()).cards[0]!.news;
  m.readNews();
  assert.deepEqual(await news(), { failed: true, reviews: 0, remarks: 0, text: 'CI failed. Failed checks: test.' });
  ctx.config.prNews = 'off';
  m.readNews();
  assert.equal(await news(), undefined);
  ctx.config.prNews = 'on';
  m.readNews();
  assert.ok(await news());
  takeNews(ctx.config.trackerDir, id);
  m.readNews();
  assert.equal(await news(), undefined);
});

test('AT-1 only the pull request that the bead\'s label names is watched', { skip }, async () => {
  const github = (n: number) => ({ findPullForBranch: async () => ghPull(n, false), checks: async () => ({ state: 'failure' as const, failed: ['test'], done: true }) });
  for (const [label, n, watched] of [['pr:acme/app#4', 4, 1], ['pr:acme/app#4', 5, 0], ['pr:acme/other#4', 4, 0], ['pr:mallory/app#4', 4, 0]] as const) {
    const { m } = forgeSetup([[label]], { host: 'github.com', github: github(n) });
    const { id } = (await m.board()).cards[0]!;
    const w = await m.pulls();
    assert.equal(w.open.length, watched, `${label}, #${n}`);
    assert.equal(w.over(id), false, 'the one its label names may be open');
  }
});

test('AT-7 a pull request from a fork closes its bead when it merges, but is not watched', { skip }, async () => {
  for (const merged of [false, true]) {
    const { m, beads } = forgeSetup([['pr:acme/app#4']], { host: 'github.com', github: { findPullForBranch: async () => ({ ...ghPull(4, merged), fork: true as const }), checks: async () => ci('success') } });
    const card = (await m.board()).cards[0]!;
    const w = await m.pulls();
    assert.deepEqual([w.open.length, w.over(card.id), beads.closed.length > 0], [0, false, merged]);
    if (!merged) assert.deepEqual([card.ciUnknown, card.pr?.number], [false, 4]);
    assert.equal(w.gone(card.id), merged);
  }
});

test('the pull request of a bead with several labels is the one with the highest number, and it is the one asked for', { skip }, async () => {
  const asked: unknown[] = [];
  const { m } = forgeSetup([['pr:acme/app#10', 'pr:acme/app#9']], { host: 'github.com', github: { findPullForBranch: async (...a) => (asked.push(a[3]), { ...ghPull(10, false), state: 'closed' }), checks: async () => ci('success') } });
  const { id } = (await m.board()).cards[0]!;
  assert.deepEqual(asked, [10]);
  assert.equal((await m.pulls()).over(id), true);
});

test('AT-7 opening a bead asks about its pull request at once; reading it again does not', { skip }, async () => {
  const seen: number[] = [];
  let now = 1_000_000;
  const { ctx } = forgeSetup([['pr:acme/app#4']], { host: 'github.com', github: {} });
  const github = { name: 'GitHub', findPullForBranch: async () => (seen.push(now), ghPull(4, false)), checks: async () => ci('success') } as unknown as Forge;
  const m = new Model(ctx, { now: () => now, originOf: async () => ({ owner: 'acme', repo: 'app', host: 'github.com' }), github: () => github });
  ctx.beads.show = async (id) => (await ctx.beads.listAll()).find((b) => b.id === id)! as never;
  ctx.beads.comments = async () => [];
  const { id } = (await m.board()).cards[0]!;
  const open = async (ms: number) => {
    now += ms;
    const n = seen.length;
    await m.detail(id);
    await new Promise((r) => setTimeout(r, 20));
    return seen.length - n;
  };
  assert.equal(await open(10_000), 1);
  assert.equal(await open(10_000), 0, 'the drawer reads it again');
  assert.equal(await open(1_000), 0);
});

test('AT-7 a pull request whose checks cannot be read is open, with unknown CI, and is watched', { skip }, async () => {
  const { m, errs } = forgeSetup([['pr:acme/app#4']], { host: 'github.com', github: { findPullForBranch: async () => ghPull(4, false), checks: async () => { throw new Error('no access to checks'); } } });
  const card = (await m.board()).cards[0]!;
  assert.deepEqual([card.stage, card.ciUnknown, card.pr?.url], ['review', true, 'https://github.com/acme/app/pull/4']);
  assert.equal(errs.length, 1);
  const w = await m.pulls();
  assert.deepEqual(w.open.map((p) => [p.pull.number, p.checks]), [[4, undefined]]);
  assert.equal(w.over(card.id), false);
});
