import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { buildCtx, type Ctx } from '../src/cli/ctx.ts';
import { createRecords } from '../src/host/records.ts';
import { Terminals, type SpawnPty } from '../src/host/terminals.ts';
import { recordEnd, recordStart, sessionsFor, writeEntry } from '../src/core/sessions.ts';
import { baseEnv } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

const SID = '11111111-2222-3333-4444-555555555555';

test('onEnded ends the session, onExited archives nothing when the vcs is not none, settle resolves', async () => {
  const tracker = tmpDir('strand-records-');
  recordStart(tracker, { sessionId: SID, beadId: 'bd-1' });
  const comments: string[] = [];
  const r = createRecords({ trackerDir: tracker, artefactsVcs: 'git', env: {}, comment: async (id, text) => void comments.push(`${id}:${text}`), warn: () => {} });
  const t = { beadId: 'bd-1', sessionId: SID, startedAt: '2000-01-01T00:00:00.000Z' };
  r.onEnded(t);
  assert.ok(sessionsFor(tracker, 'bd-1')[0]!.endedAt);
  r.onExited(t);
  await r.settle(1000);
  assert.deepEqual(comments, []);
});

test('onExited without a prior onEnded does nothing', async () => {
  const tracker = tmpDir('strand-records-');
  const r = createRecords({ trackerDir: tracker, artefactsVcs: 'none', env: {}, comment: async () => {}, warn: () => {} });
  r.onExited({ beadId: 'bd-1', sessionId: SID, startedAt: 'x' });
  await r.settle(100);
});

function sandboxEnv(): NodeJS.ProcessEnv {
  const ws = tmpDir('strand-records-ws-');
  // The workspace's tracker, where the index lives and where the fake terminals run.
  mkdirSync(join(ws, 'tracker', '.beads'), { recursive: true });
  const cfg = join(ws, 'config');
  const env: NodeJS.ProcessEnv = { ...baseEnv(), STRAND_WORKSPACE: ws, XDG_CONFIG_HOME: cfg, APPDATA: cfg, HOME: cfg, USERPROFILE: cfg };
  delete env.STRAND_GITEA_URL;
  delete env.STRAND_GITEA_TOKEN;
  delete env.STRAND_ARTEFACTS_VCS;
  // Transcripts are looked up under <home>/.claude, which is the sandbox: never the real one.
  delete env.CLAUDE_CONFIG_DIR;
  return env;
}

/** The terminal manager and its records, wired as the host wires them (src/host/main.ts), over a fake spawn. */
function hostTerminals(ctx: Ctx, spawn: SpawnPty): { terminals: Terminals; settle: (ms: number) => Promise<void> } {
  const records = createRecords({
    trackerDir: ctx.config.trackerDir,
    artefactsVcs: ctx.config.artefactsVcs,
    env: ctx.env,
    comment: (id, text) => ctx.beads.comment(id, text),
    warn: () => {},
  });
  const terminals = new Terminals({ spawn, nodePath: 'NODE', cliPath: 'CLI', maxSessions: 4, env: ctx.env, onEnded: records.onEnded, onExited: records.onExited });
  return { terminals, settle: records.settle };
}

test('a host terminal that ends, or is stopped with the host, ends its session in the index', () => {
  const ctx = buildCtx(sandboxEnv());
  const exits: (() => void)[] = [];
  const argv: string[][] = [];
  const spawn: SpawnPty = (_file, args) => (argv.push(args), {
    pid: 1,
    write() {},
    resize() {},
    kill() {},
    onData() {},
    onExit(cb) {
      exits.push(() => cb({ exitCode: 0 }));
    },
  });
  const { terminals } = hostTerminals(ctx, spawn);
  const dir = ctx.config.trackerDir;
  const SID = '0123abcd-0123-4abc-8def-0123456789ab';
  writeEntry(dir, { sessionId: SID, beadId: 'b-2', startedAt: '2020-01-01T00:00:00.000Z' });
  terminals.start({ beadId: 'b-1', cwd: dir, mode: 'work' });
  terminals.start({ beadId: 'b-2', cwd: dir, mode: 'resume', sessionId: SID });
  // What `strand work --session-id <id>` writes when the new session starts.
  const made = argv[0]![argv[0]!.indexOf('--session-id') + 1]!;
  recordStart(dir, { sessionId: made, beadId: 'b-1' });
  // A desktop session on the same bead, started after the terminal: it must stay live.
  recordStart(dir, { sessionId: 'desktop-1', beadId: 'b-1' });
  exits[0]!();
  const b1 = sessionsFor(dir, 'b-1');
  assert.ok(b1.find((s) => s.sessionId === made)!.endedAt);
  assert.equal(b1.find((s) => s.sessionId === 'desktop-1')!.endedAt, undefined);
  assert.equal(sessionsFor(dir, 'b-2')[0]!.endedAt, undefined);
  terminals.killAll();
  assert.ok(sessionsFor(dir, 'b-2')[0]!.endedAt);
});

/**
 * The host's terminal manager over fake ptys, a sandboxed home for Claude Code's transcripts and a fake
 * bead comment. `start` starts a work terminal for the bead and records its session as `strand work` would.
 */
function transcriptRig() {
  const env = sandboxEnv();
  const ctx = { ...buildCtx(env) };
  const comments: string[] = [];
  ctx.beads = { comment: async (id: string, text: string) => void comments.push(`${id} ${text}`) } as never;
  const exits: (() => void)[] = [];
  const argv: string[][] = [];
  const spawn: SpawnPty = (_file, args) => (argv.push(args), {
    pid: 1,
    write() {},
    resize() {},
    kill() {},
    onData() {},
    onExit(cb) {
      exits.push(() => cb({ exitCode: 0 }));
    },
  });
  const { terminals, settle } = hostTerminals(ctx, spawn);
  const dir = ctx.config.trackerDir;
  const projects = join(env.USERPROFILE!, '.claude', 'projects', 'C--x-app');
  mkdirSync(projects, { recursive: true });
  const start = (beadId: string): string => {
    terminals.start({ beadId, cwd: dir, mode: 'work' });
    const a = argv.at(-1)!;
    const sid = a[a.indexOf('--session-id') + 1]!;
    recordStart(dir, { sessionId: sid, beadId });
    return sid;
  };
  /** Claude Code's transcript for a session, under the sandboxed home. */
  const transcript = (sid: string, text = '{"a":1}\n'): string => {
    const file = join(projects, `${sid}.jsonl`);
    writeFileSync(file, text);
    return file;
  };
  const gz = (beadId: string, sid: string) => join(dir, 'artefacts', beadId, 'sessions', `${sid}.jsonl.gz`);
  return { dir, exits, terminals, settle, comments, start, transcript, gz };
}

test('a stop archives a transcript only after the terminal has exited', async () => {
  const r = transcriptRig();
  const s1 = r.start('b-1');
  r.transcript(s1);
  r.terminals.killAll();
  // The end is recorded at once, with the path; Claude may still be writing, so nothing is archived yet.
  assert.ok(sessionsFor(r.dir, 'b-1')[0]!.endedAt);
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(existsSync(r.gz('b-1', s1)), false);
  r.exits[0]!();
  await r.settle(2000);
  assert.equal(sessionsFor(r.dir, 'b-1')[0]!.archived, true);
  assert.ok(existsSync(r.gz('b-1', s1)));
});

test('a terminal that exits after a /clear ends and archives the session that replaced its first one', async () => {
  const r = transcriptRig();
  const s1 = r.start('b-1');
  // What the hooks write on /clear: the end of s1, then s2 linked to it.
  recordEnd(r.dir, { sessionId: s1 });
  const s2 = '11111111-2222-4333-8444-555555555555';
  recordStart(r.dir, { sessionId: s2, beadId: 'b-1', replaces: s1 });
  r.transcript(s2);
  r.exits[0]!();
  await r.settle(2000);
  const e2 = sessionsFor(r.dir, 'b-1').find((e) => e.sessionId === s2)!;
  assert.ok(e2.endedAt);
  assert.equal(e2.archived, true);
  assert.ok(existsSync(r.gz('b-1', s2)));
});

test('a stop whose terminal does not exit in time leaves the transcript for strand archive', async () => {
  const r = transcriptRig();
  const s1 = r.start('b-1');
  const file = r.transcript(s1);
  r.terminals.killAll();
  await r.settle(30);
  const e = sessionsFor(r.dir, 'b-1')[0]!;
  assert.equal(e.transcriptPath, file);
  assert.equal(e.archived, undefined);
  // A late exit after the bound does not archive either: the server is going away.
  r.exits[0]!();
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(existsSync(r.gz('b-1', s1)), false);
  assert.equal(sessionsFor(r.dir, 'b-1')[0]!.archived, undefined);
});

test('a session the host ends gets its transcript path and is archived off the request path', async () => {
  const { dir, exits, settle, comments, start, transcript: write } = transcriptRig();
  const s1 = start('b-1');
  start('b-2');
  // A transcript for s1 only.
  const transcript = write(s1);
  exits[0]!();
  exits[1]!();
  const e1 = sessionsFor(dir, 'b-1')[0]!;
  assert.equal(e1.transcriptPath, transcript);
  assert.equal(sessionsFor(dir, 'b-2')[0]!.transcriptPath, undefined, 'no file: no path');
  await settle(2000);
  const gz = join(dir, 'artefacts', 'b-1', 'sessions', `${s1}.jsonl.gz`);
  assert.equal(gunzipSync(readFileSync(gz)).toString(), '{"a":1}\n');
  assert.equal(sessionsFor(dir, 'b-1')[0]!.archived, true);
  assert.deepEqual(comments, [`b-1 session ${s1} archived`]);
});
