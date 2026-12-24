import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ListedBead } from '../src/core/bd.ts';
import type { Config } from '../src/core/config.ts';
import type { Ctx } from '../src/cli/ctx.ts';
import { main as manage } from '../src/cli/commands/manage.ts';
import { main as work } from '../src/cli/commands/work.ts';
import { goneHostLines } from '../src/core/audit.ts';
import { applyPrefixMigration, planPrefixMigration } from '../src/core/migrate-prefix.ts';
import {
  beadForSession,
  endTerminalSession,
  liveSessions,
  managerFor,
  managerSessions,
  markNeedsYou,
  pendingArchives,
  recordEnd,
  recordManagerStart,
  recordStart,
  sessionsFor,
  writeEntry,
} from '../src/core/sessions.ts';
import { tmpDir } from './fixtures/tmp.ts';

const S1 = '11111111-0123-4abc-8def-0123456789ab';
const S2 = '22222222-0123-4abc-8def-0123456789ab';

function bead(id: string, over: Partial<ListedBead> = {}): ListedBead {
  return { id, title: `title ${id}`, status: 'open', priority: 2, issue_type: 'task', labels: ['repo:svc'], dependencies: [], ...over };
}

const BEADS = [
  bead('sub-e1', { issue_type: 'epic', labels: [] }),
  bead('sub-e2', { issue_type: 'epic', labels: [], status: 'closed' }),
  bead('sub-m1', { issue_type: 'milestone', labels: [] }),
  bead('sub-a1', { parent: 'sub-e1' }),
];

function setup(over: Partial<Config> = {}, env: NodeJS.ProcessEnv = {}) {
  const ws = tmpDir('strand-manage-');
  mkdirSync(join(ws, 'svc'));
  const app = join(ws, 'app');
  mkdirSync(join(app, '.claude-plugin'), { recursive: true });
  const tracker = join(ws, 'tracker');
  const calls: string[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const config: Config = {
    workspaceRoot: ws,
    trackerDir: tracker,
    docsRepo: join(ws, 'docs'),
    wip: { build: 3, review: 3, mode: 'warn' },
    artefactsVcs: 'none',
    cockpit: { maxSessions: 4 },
    ...over,
  };
  // Any write throws: a manager chat claims nothing and writes no comment.
  const beads = {
    async listAll() {
      calls.push('listAll');
      return BEADS;
    },
    async claim(id: string) {
      calls.push(`claim ${id}`);
    },
    async comment(id: string) {
      calls.push(`comment ${id}`);
    },
  };
  const ctx = {
    config,
    beads,
    out: (s: string) => void out.push(s),
    err: (s: string) => void err.push(s),
    env: { STRAND_DRY_RUN_CLAUDE: '1', ...env },
    cwd: join(ws, 'svc'),
    pluginRoot: app,
  } as unknown as Ctx;
  const start = async (args: string[]) => {
    out.length = 0;
    assert.equal(await manage([...args, '--json'], ctx), 0);
    return JSON.parse(out[0]!) as { command: string; args: string[]; cwd: string; sessionId: string; scope: string; env: Record<string, string> };
  };
  const raw = (sid: string) => JSON.parse(readFileSync(join(tracker, '.strand', 'sessions', `${sid}.json`), 'utf8')) as Record<string, unknown>;
  return { ctx, ws, app, tracker, calls, out, err, start, raw };
}

test('AT-1 manage starts a workspace chat in the workspace root, records a manager session and claims nothing', async () => {
  const t = setup();
  const r = await t.start([]);
  assert.equal(r.cwd, t.ws);
  assert.equal(r.scope, 'workspace');
  assert.deepEqual(r.args, ['--session-id', r.sessionId, '--model', 'opus', '--effort', 'high', '--plugin-dir', t.app, '--name', 'Workspace chat']);
  assert.equal(r.env.STRAND_MANAGER_SCOPE, 'workspace');
  assert.equal(r.env.STRAND_MANAGER_SESSION, r.sessionId);
  assert.deepEqual(t.calls.filter((c) => c !== 'listAll'), []);
  const e = t.raw(r.sessionId);
  assert.equal(e.manager, true);
  assert.equal(e.scope, 'workspace');
  // An older Strand drops an entry with no beadId, so it cannot take the chat for bead work either.
  assert.ok(!('beadId' in e));
  assert.equal(existsSync(join(t.tracker, '.strand', 'bindings')), false);
});

test('AT-1 the chat takes model, effort and permission mode from the config, and the message bridge under the host', async () => {
  const t = setup(
    { claudeModel: 'sonnet', claudeEffort: 'default', claudePermissionMode: 'auto' },
    { STRAND_HOST_PIPE: '/tmp/x.sock', STRAND_HOST_ID: 'a'.repeat(32), STRAND_BEAD_ID: 'sub-a1', STRAND_SPEC_FORMAT: 'gwt' },
  );
  mkdirSync(join(t.app, 'src', 'host'), { recursive: true });
  writeFileSync(join(t.app, 'src', 'host', 'mcp-bridge.ts'), '');
  const r = await t.start([]);
  assert.deepEqual(r.args.slice(2, 6), ['--model', 'sonnet', '--permission-mode', 'auto']);
  assert.ok(r.args[r.args.indexOf('--mcp-config') + 1]!.includes('strand-messages'));
  assert.equal(r.args.at(-2), '--name');
  assert.equal(t.raw(r.sessionId).host, 'a'.repeat(32));
});

test('AT-1 a real start runs claude in the workspace root without the bead variables of the shell it came from', { skip: process.platform === 'win32' ? 'a shell script stands in for claude' : false }, async () => {
  const seen = join(tmpDir('strand-manage-out-'), 'seen');
  const fake = join(tmpDir('strand-manage-bin-'), 'claude');
  writeFileSync(fake, `#!/bin/sh\n{ pwd; echo "bead=$STRAND_BEAD_ID"; echo "scope=$STRAND_MANAGER_SCOPE"; } > '${seen}'\n`, { mode: 0o755 });
  const t = setup({ claudePath: fake });
  t.ctx.env = { PATH: process.env.PATH, STRAND_BEAD_ID: 'sub-a1' };
  assert.equal(await manage([], t.ctx), 0);
  const lines = readFileSync(seen, 'utf8').trim().split('\n');
  assert.ok(lines[0]!.endsWith(t.ws.split('/').pop()!));
  assert.deepEqual(lines.slice(1), ['bead=', 'scope=workspace']);
});

test('AT-1 a claude that cannot start ends the entry and comments nowhere', async () => {
  const t = setup({ claudePath: join(tmpDir('strand-none-'), 'missing-claude') });
  t.ctx.env = {};
  await assert.rejects(manage(['--session-id', S1], t.ctx));
  assert.ok(t.raw(S1).endedAt);
  assert.deepEqual(t.calls, []);
});

test('AT-2 --epic and --milestone start a chat for an open epic or milestone', async () => {
  const t = setup();
  const e = await t.start(['--epic', 'sub-e1']);
  assert.equal(e.scope, 'sub-e1');
  assert.equal(e.cwd, t.ws);
  assert.equal(e.args.at(-1), 'Chat: sub-e1 title sub-e1');
  assert.equal(t.raw(e.sessionId).scope, 'sub-e1');
  const m = await t.start(['--milestone', 'sub-m1', '--session-id', S1]);
  assert.equal(m.sessionId, S1);
  assert.equal(t.raw(S1).scope, 'sub-m1');
  assert.deepEqual(t.calls.filter((c) => c !== 'listAll'), []);
});

test('AT-2 any other id fails with the reason and starts nothing', async () => {
  const t = setup();
  const bad: [string[], RegExp][] = [
    [['--epic', 'sub-zz'], /sub-zz was not found/],
    [['--epic', 'sub-e2'], /sub-e2 is closed/],
    [['--epic', 'sub-a1'], /sub-a1 is not an epic\. Choose an epic\./],
    [['--epic', 'sub-m1'], /sub-m1 is not an epic\. Choose an epic\./],
    [['--milestone', 'sub-e1'], /sub-e1 is not a milestone\. Choose a milestone\./],
    [['--epic', 'workspace'], /workspace was not found/],
    [['--epic', '../x'], /is not a bead id/],
    [['--epic', 'sub-e1', '--milestone', 'sub-m1'], /not both/],
    [['--resume', S1, '--session-id', S2], /not both/],
    [['--session-id', 'nope'], /is not a session id/],
    [['sub-e1'], /usage/],
  ];
  for (const [args, re] of bad) await assert.rejects(manage(args, t.ctx), re, args.join(' '));
  assert.equal(existsSync(join(t.tracker, '.strand')), false);
  assert.deepEqual(t.out, []);
});

test('AT-3 --resume makes an ended session of the same chat live again', async () => {
  const t = setup();
  recordManagerStart(t.tracker, { sessionId: S1, scope: 'sub-e1' });
  recordEnd(t.tracker, { sessionId: S1 });
  const r = await t.start(['--epic', 'sub-e1', '--resume', S1]);
  assert.deepEqual(r.args.slice(0, 2), ['--resume', S1]);
  assert.equal(t.raw(S1).endedAt, undefined);
  assert.equal(t.raw(S1).scope, 'sub-e1');
});

test('AT-3 a session of another chat, a bead session and a released session are refused', async () => {
  const t = setup();
  recordManagerStart(t.tracker, { sessionId: S1, scope: 'sub-e1' });
  recordEnd(t.tracker, { sessionId: S1 });
  recordStart(t.tracker, { sessionId: S2, beadId: 'sub-e1' });
  await assert.rejects(manage(['--resume', S1], t.ctx), /is not one of this chat/);
  await assert.rejects(manage(['--milestone', 'sub-m1', '--resume', S1], t.ctx), /is not one of this chat/);
  await assert.rejects(manage(['--epic', 'sub-e1', '--resume', S2], t.ctx), /is not one of this chat/);
  await assert.rejects(manage(['--epic', 'sub-e1', '--resume', '../x'], t.ctx), /is not one of this chat/);
  writeEntry(t.tracker, { ...managerFor(t.tracker, S1)!, released: true });
  await assert.rejects(manage(['--epic', 'sub-e1', '--resume', S1], t.ctx), /was released/);
  assert.ok(t.raw(S1).endedAt);
  await assert.rejects(manage(['--session-id', S1], t.ctx), /exists already/);
});

test('the index keeps manager and bead sessions apart, whatever lists them', async () => {
  const t = setup();
  recordManagerStart(t.tracker, { sessionId: S1, scope: 'sub-a1' });
  assert.equal(beadForSession(t.tracker, S1), undefined);
  assert.deepEqual(sessionsFor(t.tracker, 'sub-a1'), []);
  assert.deepEqual(liveSessions(t.tracker), []);
  assert.deepEqual(managerSessions(t.tracker, 'sub-a1').map((e) => e.sessionId), [S1]);
  // The bead's terminal ends no chat session, and the chat's ends its own.
  const since = '2020-01-01T00:00:00.000Z';
  assert.deepEqual(endTerminalSession(t.tracker, { beadId: 'sub-a1', sessionId: S1, startedAt: since }), []);
  // strand work neither resumes it nor takes its id for a new session.
  await assert.rejects(work(['sub-a1', '--resume', S1], t.ctx), /is not one of bead/);
  await assert.rejects(work(['sub-a1', '--session-id', S1], t.ctx), /exists already/);
  assert.equal(markNeedsYou(t.tracker, S1), true);
  recordManagerStart(t.tracker, { sessionId: S2, scope: 'sub-a1', replaces: S1 });
  const ended = endTerminalSession(t.tracker, { beadId: 'chat:sub-a1', chat: 'sub-a1', sessionId: S1, startedAt: since });
  assert.deepEqual(ended.map((e) => e.sessionId), [S1, S2], 'a /clear in the chat ends with it');
  assert.equal(managerFor(t.tracker, S1)!.needsYou, undefined);
  assert.equal(pendingArchives(t.tracker).length, 2);
});

test('a bead session started from a manager chat does not inherit the chat', async () => {
  const t = setup({}, { STRAND_MANAGER_SCOPE: 'workspace', STRAND_MANAGER_SESSION: S1 });
  t.out.length = 0;
  await work(['sub-a1', '--json'], t.ctx);
  const env = (JSON.parse(t.out[0]!) as { env: Record<string, string> }).env;
  assert.equal(env.STRAND_MANAGER_SCOPE, '');
  assert.equal(env.STRAND_MANAGER_SESSION, '');
});

test('migrate-prefix renames the scope of a chat with its epic', () => {
  const t = setup();
  recordManagerStart(t.tracker, { sessionId: S1, scope: 'sub-e1' });
  recordManagerStart(t.tracker, { sessionId: S2, scope: 'workspace' });
  applyPrefixMigration(t.tracker, planPrefixMigration(t.tracker, 'sub', 'new'));
  assert.equal(managerFor(t.tracker, S1)!.scope, 'new-e1');
  assert.equal(managerFor(t.tracker, S2)!.scope, 'workspace');
});

test('audit reports a live chat whose session host is gone', () => {
  const t = setup();
  recordManagerStart(t.tracker, { sessionId: S1, scope: 'workspace', host: 'a'.repeat(32) });
  assert.match(goneHostLines(managerSessions(t.tracker), []).join('\n'), /the manager chat for workspace ran in a session host that is gone/);
  assert.deepEqual(goneHostLines(managerSessions(t.tracker), ['a'.repeat(32)]), []);
});
