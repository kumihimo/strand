import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { buildCtx } from '../src/cli/ctx.ts';
import { startCockpit } from '../src/cli/commands/cockpit.ts';
import type { ListedBead } from '../src/core/bd.ts';
import { recordStart, sessionsFor } from '../src/core/sessions.ts';
import { readHostFile, writeHostFile } from '../src/host/hostfile.ts';
import { readJournal, writeJournal } from '../src/host/journal.ts';
import { ensurePrivateDir, hostFile, journalFile, logFile, runDir } from '../src/host/paths.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const RUN = pathToFileURL(join(REPO, 'src', 'host', 'run.ts')).href;
const posix = process.platform !== 'win32';

/**
 * A fake `strand.ts`: prints a short hash of each PATH entry on its own line (a Windows console wraps a long line
 * and inserts escape codes), then READY, then answers each line it reads with GOT:<line>.
 */
const FAKE_CLI = [
  "const { createHash } = process.getBuiltinModule('node:crypto');",
  "const sep = process.platform === 'win32' ? ';' : ':';",
  "for (const p of (process.env.PATH ?? process.env.Path ?? '').split(sep)) console.log('P:' + createHash('sha1').update(p).digest('hex').slice(0, 12));",
  "console.log('READY');",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (d) => { for (const l of d.split(/[\\r\\n]+/)) if (l) console.log('GOT:' + l); });",
].join('\n');

const row = (id: string): ListedBead => ({
  id, title: id, status: 'in_progress', priority: 2, issue_type: 'task', labels: ['repo:app'], dependencies: [], acceptance_criteria: '',
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A sandboxed config, tracker, workspace and fake host root. The host and its sessions are killed when the test ends. */
function sandbox(t: TestContext) {
  const configDir = tmpDir('strand-chcfg-');
  const trackerDir = tmpDir('strand-chtrk-');
  const ws = tmpDir('strand-chws-');
  const home = tmpDir('strand-chhome-');
  const root = tmpDir('strand-chroot-');
  mkdirSync(join(ws, 'app'));
  // An existing tracker: the cockpit creates none.
  mkdirSync(join(trackerDir, '.beads'));
  mkdirSync(join(root, 'src', 'cli'), { recursive: true });
  writeFileSync(join(root, 'src', 'cli', 'strand.ts'), FAKE_CLI);
  // The launcher runs <root>/src/host/run.ts: here, a stub that runs this checkout's host.
  mkdirSync(join(root, 'src', 'host'), { recursive: true });
  writeFileSync(join(root, 'src', 'host', 'run.ts'), `import ${JSON.stringify(RUN)};\n`);
  // A tool setup installed off PATH (ADR 0029): the session must find it.
  const butDir = join(ws, 'gb');
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ trackerDir, workspaceRoot: ws, butPath: join(butDir, 'but') }));
  const env: NodeJS.ProcessEnv = {
    ...baseEnv(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_RUNTIME_DIR: tmpDir('strand-chrt-'),
    STRAND_CONFIG_DIR: configDir,
    STRAND_WORKSPACE: ws,
  };
  delete env.STRAND_GITEA_URL;
  delete env.STRAND_GITEA_TOKEN;
  t.after(() => {
    const kill = (pid: number, group: boolean) => {
      try {
        process.kill(group && posix ? -pid : pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    };
    let logged: number[] = [];
    try {
      logged = [...readFileSync(logFile(configDir), 'utf8').matchAll(/started host \w+, pid (\d+)/g)].map((m) => Number(m[1]));
    } catch {
      // No host was started.
    }
    const info = readHostFile(hostFile(configDir));
    for (const pid of [...logged, ...(info ? [info.pid] : [])]) kill(pid, false);
    for (const e of readJournal(journalFile(configDir))) kill(e.pgid ?? e.pid, true);
  });
  return { configDir, trackerDir, root, env, butDir };
}

/** A cockpit over the sandbox, with a fake bd that lists one bead. */
async function cockpit(sb: ReturnType<typeof sandbox>) {
  const ctx = { ...buildCtx(sb.env, { out: () => {}, err: () => {} }), beads: { listAll: async () => [row('t-1')] } as never };
  const started = await startCockpit({ ctx, port: 0, open: false, hostRoot: sb.root });
  const base = `http://127.0.0.1:${started.port}`;
  const api = (path: string, init: { method?: string; body?: unknown } = {}) =>
    fetch(base + path, {
      method: init.method ?? 'GET',
      headers: { 'x-strand-key': started.key, ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  return { ...started, base, api };
}

test('AT-2 a session outlives the cockpit; a second cockpit lists it, replays its output and types into it', async (t) => {
  const sb = sandbox(t);
  const first = await cockpit(sb);
  let closed = false;
  t.after(async () => {
    if (!closed) await first.close();
  });
  const r = await first.api('/api/beads/t-1/session', { method: 'POST', body: { mode: 'work' } });
  assert.equal(r.status, 201, await r.clone().text());
  const { terminal } = (await r.json()) as { terminal: { id: string; beadId: string } };
  assert.equal(terminal.beadId, 't-1');
  await until(() => readJournal(journalFile(sb.configDir)).length === 1, 'the journal entry');
  const pid = readJournal(journalFile(sb.configDir))[0]!.pid;

  await first.close();
  closed = true;
  await sleep(200);
  assert.ok(alive(pid), 'the session outlives the cockpit');

  const second = await cockpit(sb);
  t.after(() => second.close());
  const list = (await (await second.api('/api/terminals')).json()) as { available: boolean; terminals: { id: string; exited?: unknown }[] };
  assert.equal(list.available, true);
  assert.deepEqual(list.terminals.map((x) => [x.id, x.exited]), [[terminal.id, undefined]]);

  const sock = new WebSocket(`ws://127.0.0.1:${second.port}/api/terminals/${terminal.id}/io`, {
    headers: { cookie: `strand_key=${second.key}`, origin: second.base },
  });
  t.after(() => sock.terminate());
  let text = '';
  sock.on('message', (d, binary) => {
    if (binary) text += Buffer.isBuffer(d) ? d.toString('utf8') : Buffer.from(d as ArrayBuffer).toString('utf8');
  });
  await new Promise<void>((res, rej) => {
    sock.once('open', () => res());
    sock.once('error', rej);
  });
  await until(() => /READY/.test(text), 'the replayed ring');
  // The cockpit's environment, with the tools found off PATH, reached the session through the host.
  assert.ok(text.includes('P:' + createHash('sha1').update(sb.butDir).digest('hex').slice(0, 12)), 'the GitButler folder is on the session PATH');
  sock.send(JSON.stringify({ type: 'input', data: 'hello\r' }));
  await until(() => /GOT:hello/.test(text), 'the typed line in the session');
});

test('a cockpit that starts after a host died hard ends that host\'s sessions and removes its host file', async (t) => {
  const sb = sandbox(t);
  let dead = 0;
  await runWith(process.execPath, ['-e', ''], { env: sb.env, onSpawn: (p) => (dead = p) });
  await until(() => !alive(dead), 'the child to exit');
  const id = 'a'.repeat(32);
  const sid = '0123abcd-0123-4abc-8def-0123456789ab';
  ensurePrivateDir(runDir(sb.configDir));
  writeHostFile(hostFile(sb.configDir), { protocol: 1, version: 'x', pid: dead, key: 'b'.repeat(64), id, startedAt: '2026-01-01T00:00:00.000Z' });
  writeJournal(journalFile(sb.configDir), [{ hostId: id, sessionId: sid, beadId: 't-1', startedAt: '2026-01-01T00:00:00.000Z', trackerDir: sb.trackerDir, pid: dead }]);
  recordStart(sb.trackerDir, { sessionId: sid, beadId: 't-1', host: id });

  const c = await cockpit(sb);
  t.after(() => c.close());
  assert.ok(sessionsFor(sb.trackerDir, 't-1')[0]!.endedAt, 'the dead host\'s session is ended');
  assert.equal(existsSync(hostFile(sb.configDir)), false);
  assert.deepEqual(readJournal(journalFile(sb.configDir)), []);
  const list = (await (await c.api('/api/terminals')).json()) as { terminals: unknown[] };
  assert.deepEqual(list.terminals, [], 'no host is started to list');
});
