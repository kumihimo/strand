// `strand tui` in a real pseudo-terminal: what SSH gives it, with no display and no desktop app.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { run } from '../src/core/exec.ts';
import { liveSessions, recordEnd } from '../src/core/sessions.ts';
import { seedDemo } from '../scripts/seed-demo.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';
import { inPty, type Pty } from './fixtures/vt.ts';

const root = resolve(import.meta.dirname, '..');
const STRAND = join(root, 'src', 'cli', 'strand.ts');
const hasBd = await run('bd', ['--version']).then((r) => r.code === 0, () => false);
// The stand-in claude and the stty checks are POSIX.
const skip = process.platform === 'win32' ? 'POSIX only' : hasBd ? false : 'bd not on PATH';

let ws = '';
let env: NodeJS.ProcessEnv = {};
let ids: Awaited<ReturnType<typeof seedDemo>>;
const open: Pty[] = [];

before(async () => {
  if (skip) return;
  ws = tmpDir('strand-tui-pty-');
  ids = await seedDemo(ws);
  const cfg = join(ws, '.config');
  const bin = join(ws, 'bin');
  mkdirSync(bin);
  // Says what it was given, waits for a line, and ends with that line as its exit code.
  writeFileSync(join(bin, 'claude'), `#!/bin/sh\necho "STAND-IN $*" | cut -c1-60\nprintf '%s\\n' "$@" > '${join(ws, 'claude.txt')}'\nprintf 'ready> '\nread code\nexit "$code"\n`);
  chmodSync(join(bin, 'claude'), 0o755);
  env = { ...baseEnv(), PATH: `${bin}${delimiter}${process.env.PATH}`, STRAND_WORKSPACE: ws, XDG_CONFIG_HOME: cfg, APPDATA: cfg, HOME: cfg, USERPROFILE: cfg, CLAUDE_CONFIG_DIR: join(cfg, '.claude'), LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' };
  for (const k of ['DISPLAY', 'WAYLAND_DISPLAY', 'STRAND_GITEA_URL', 'STRAND_GITEA_TOKEN', 'NO_COLOR', 'STRAND_DRY_RUN_CLAUDE']) delete env[k];
});
after(() => {
  for (const t of open) {
    try {
      t.p.kill();
    } catch {
      // Ended.
    }
  }
});

const tui = async (o: { env?: NodeJS.ProcessEnv; cols?: number; rows?: number; script?: string } = {}): Promise<Pty> => {
  const opts = { cwd: ws, env: { ...env, NODE: process.execPath, STRAND, ...o.env }, cols: o.cols, rows: o.rows };
  const t = o.script ? await inPty('sh', ['-c', o.script], opts) : await inPty(process.execPath, [STRAND, 'tui'], opts);
  open.push(t);
  return t;
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** What the terminal was told on the way out. */
const restored = (t: Pty) => {
  assert.equal(t.vt.alt, false, 'the normal screen is back');
  assert.equal(t.vt.cursor, true, 'the cursor shows');
  const end = t.vt.raw.slice(t.vt.raw.lastIndexOf('\x1b[?1049h'));
  for (const off of ['\x1b[?2004l', '\x1b[?7h', '\x1b[?1049l']) assert.ok(end.includes(off), JSON.stringify(off));
};
/** The terminal's own settings before and after a command, as stty prints them. */
const aroundStty = (command: string) => `echo "A=$(stty -g)"; ${command}; echo "code=$?"; echo "B=$(stty -g)"`;
const sameStty = (t: Pty) => {
  const [, a] = /A=(\S+)/.exec(t.vt.raw) ?? assert.fail(t.vt.raw);
  const [, b] = /B=(\S+)/.exec(t.vt.raw) ?? assert.fail('no settings after it');
  assert.equal(b, a);
};

test('opens full screen with no display and no desktop app, and q gives the terminal back', { skip }, async () => {
  const t = await tui({ script: aroundStty('"$NODE" "$STRAND" tui') });
  await t.see(/Waiting on you 2/);
  assert.ok(t.vt.alt);
  assert.equal(t.vt.cursor, false);
  assert.match(t.vt.text, /1 Brief {3}2 Board/);
  t.type('2');
  await t.see(/Backlog 3/);
  t.type('q');
  assert.equal(await t.code, 0);
  assert.match(t.vt.raw, /code=0/);
  restored(t);
  sameStty(t);
});

test('paints a frame before it reads the tracker', { skip }, async () => {
  const t = await tui();
  await t.see(/Reading the tracker/);
  await t.see(/Waiting on you/);
  t.type('\x03');
  assert.equal(await t.code, 0);
  restored(t);
});

test('a start hands the terminal to strand work and comes back when it ends', { skip }, async () => {
  const t = await tui();
  await t.see(/Waiting on you 2/);
  // Down to the first Ready bead, the bug, which is in Backlog.
  t.type('\x1b[B\x1b[B\r');
  await t.see(/I want the currency/);
  t.type('s');
  await t.see(/ready>/);
  assert.equal(t.vt.alt, false, 'the session has the normal screen');
  assert.equal(t.vt.cursor, true);
  // The session reads the keys, not the TUI: q would quit it.
  t.type('q');
  await wait(300);
  t.type('\x7f0\r');
  await t.see(/strand work \S+ ended\./);
  assert.ok(t.vt.alt);
  const args = readFileSync(join(ws, 'claude.txt'), 'utf8');
  assert.match(args, new RegExp(ids.bug.replace('.', '\\.')));
  assert.match(args, /--session-id/);
  t.type('\x1b');
  await t.see(/Waiting on you/);
  t.type('q');
  assert.equal(await t.code, 0);
  restored(t);
});

test('a session that fails leaves its message to read first', { skip }, async () => {
  const t = await tui();
  await t.see(/Waiting on you/);
  t.type('2');
  await t.see(/Verify 1/);
  t.type('/Page\r\r');
  await t.see(/return pages/);
  t.type('s');
  await t.see(/ready>/);
  t.type('3\r');
  await t.see(/ended with exit code 3\. Press any key/);
  t.type(' ');
  await t.see(/Verify · in progress/);
  t.type('q');
  assert.equal(await t.code, 0);
});

test('a resize repaints, down to a size too small and back; NO_COLOR sends no colour', { skip }, async () => {
  const t = await tui({ env: { NO_COLOR: '1' } });
  await t.see(/Waiting on you/);
  t.p.resize(30, 8);
  await t.see(/Strand needs 40x12/);
  t.p.resize(100, 30);
  await t.see(/Waiting on you/);
  await t.see(/^.{80,}read \d\d:\d\d:\d\d/m, 'the wider status line');
  assert.doesNotMatch(t.vt.raw, /\x1b\[[0-9;]*3[0-7]m/);
  t.type('q');
  assert.equal(await t.code, 0);
});

for (const [signal, code] of [['SIGTERM', 143], ['SIGHUP', 129], ['SIGINT', 130], ['SIGQUIT', 131]] as const) {
  test(`${signal} gives the terminal back`, { skip }, async () => {
    const t = await tui();
    await t.see(/Waiting on you/);
    process.kill(t.p.pid, signal);
    assert.equal(await t.code, code);
    restored(t);
  });
}

/** The TUI on the bead in Verify, ready for `s`. */
const onVerify = async (o: Parameters<typeof tui>[0] = {}): Promise<Pty> => {
  const t = await tui(o);
  await t.see(/Waiting on you/);
  t.type('2/Page\r\r');
  await t.see(/return pages/);
  return t;
};
/** Start a session, also beside one the index still lists. */
const start = async (t: Pty) => {
  t.type('s');
  await t.see(/ready>|already has a live session/);
  if (/already has/.test(t.vt.text)) t.type('y');
  await t.see(/ready>/);
};
/** Another stand-in for claude, for one test. */
const withClaude = async (body: string, fn: () => Promise<void>) => {
  const file = join(ws, 'bin', 'claude');
  const was = readFileSync(file, 'utf8');
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  try {
    await fn();
  } finally {
    writeFileSync(file, was);
  }
};

for (const [what, stop] of [['q', (t: Pty) => t.type('q')], ['SIGTERM', (t: Pty) => process.kill(t.p.pid, 'SIGTERM')]] as const) {
  test(`${what} while a session is starting starts none`, { skip }, async () => {
    // The stand-in runs no hooks, so its sessions stay live in the index and the start would ask first.
    const tracker = join(ws, 'tracker');
    for (const x of liveSessions(tracker)) recordEnd(tracker, { sessionId: x.sessionId });
    const t = await onVerify();
    rmSync(join(ws, 'claude.txt'), { force: true });
    t.type('s');
    await wait(20);
    stop(t);
    const code = await Promise.race([t.code, wait(8000).then(() => 'still up')]);
    assert.equal(code, what === 'q' ? 0 : 143);
    await wait(1000);
    assert.equal(existsSync(join(ws, 'claude.txt')), false, 'claude did not run');
    restored(t);
  });
}

test('after a session: its key modes are reset and what was typed ahead is dropped', { skip }, async () => {
  await withClaude(`printf '\\033[>1u\\033[>4;2mready> '\nread c\nsleep 1\nexit "$c"`, async () => {
    const t = await onVerify();
    await start(t);
    const from = t.vt.raw.length;
    t.type('0\r');
    await wait(200);
    t.type('n');
    await t.see(/strand work \S+ ended\./);
    await wait(400);
    assert.doesNotMatch(t.vt.text, /New bead/);
    assert.match(t.vt.raw.slice(from), /\x1b\[<\d+u/, 'the kitty keyboard protocol');
    assert.match(t.vt.raw.slice(from), /\x1b\[>4;0m/, 'modifyOtherKeys');
    // A key typed ahead must not wave the reason of a failure through either.
    await start(t);
    t.type('3\r');
    await wait(200);
    t.type('n');
    await t.see(/exit code 3\. Press any key/);
    await wait(400);
    assert.equal(t.vt.alt, false, 'it waits for a key pressed now');
    t.type(' ');
    await t.see(/return pages/);
    t.type('q');
    assert.equal(await t.code, 0);
  });
});

test('a crash gives the terminal back and says what broke', { skip }, async () => {
  const boom = join(ws, 'boom.mjs');
  writeFileSync(boom, `setTimeout(() => { throw new Error('boom from a timer'); }, 2500);\n`);
  const t = await tui({ script: aroundStty(`"$NODE" --import '${boom}' "$STRAND" tui`) });
  await t.see(/Brief/);
  await t.code;
  assert.match(t.vt.raw, /boom from a timer/);
  assert.match(t.vt.raw, /code=1/);
  assert.ok(t.vt.raw.lastIndexOf('boom from') > t.vt.raw.lastIndexOf('\x1b[?1049l'), 'said on the normal screen');
  restored(t);
  sameStty(t);
});

test('Ctrl+Z goes to the shell and fg comes back', { skip }, async () => {
  // An interactive shell has job control.
  const t = await inPty('sh', ['-i'], { cwd: ws, env: { ...env, PS1: 'sh> ', NODE: process.execPath, STRAND } });
  open.push(t);
  t.type('"$NODE" "$STRAND" tui\r');
  await t.see(/Waiting on you/);
  t.type('\x1a');
  await t.see(/Stopped[^]*sh>/);
  assert.equal(t.vt.alt, false);
  assert.equal(t.vt.cursor, true);
  t.type('echo in-the-shell\r');
  await t.see(/^in-the-shell/m);
  t.type('fg\r');
  await t.see(/Waiting on you/);
  assert.ok(t.vt.alt);
  t.type('2');
  await t.see(/Backlog/);
  t.type('q');
  await t.see(/sh>/);
  t.type('exit\r');
  await t.code;
});

test('when the terminal goes, the TUI goes, also while a session has it', { skip }, async () => {
  const gone = async (pid: number) => {
    for (let i = 0; i < 100; i++) {
      try {
        process.kill(pid, 0);
      } catch {
        return;
      }
      await wait(100);
    }
    assert.fail(`${pid} still runs`);
  };
  const t = await tui();
  await t.see(/Waiting on you/);
  t.p.kill();
  await gone(t.p.pid);
  const u = await tui();
  await u.see(/Waiting on you/);
  u.type('2/Page\r\r');
  await u.see(/return pages/);
  u.type('s');
  await u.see(/ready>|already has a live session/);
  if (/already has/.test(u.vt.text)) {
    u.type('y');
    await u.see(/ready>/);
  }
  u.p.kill();
  await gone(u.p.pid);
});

test('without a terminal it says so on one line and exits non-zero', { skip: false }, async () => {
  const r = await runWith(process.execPath, [STRAND, 'tui'], { env: skip ? baseEnv() : env });
  assert.notEqual(r.code, 0);
  assert.equal(r.stdout, '');
  assert.match(r.stderr, /^error: strand tui needs a terminal[^\n]*\n$/);
});
