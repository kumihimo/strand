import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { plainLine } from '../src/core/news.ts';
import { dialogWaits, entryFor, recordStart } from '../src/core/sessions.ts';
import { BUSY, IdleWatch, QUIET_OUTPUT_MS } from '../src/host/idle.ts';
import { Terminals, loadNodePty } from '../src/host/terminals.ts';
import { TerminalInputError } from '../src/host/terminal-api.ts';
import { RecordingPty, hostRig } from './fixtures/host-rig.ts';
import { HostTerminals } from '../src/host/client.ts';
import { baseEnv } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

/** What the watch says at t=100 s after these keys, with the prompts at the times given (in s). */
function after(keys: [number, string][], f: { prompts?: number[]; dialogs?: [at: number, over: number][] } = {}, output: [number, string][] = []) {
  const w = new IdleWatch();
  const all = [...keys.map(([t, d]) => ({ t, in: d })), ...output.map(([t, d]) => ({ t, out: d }))].sort((a, b) => a.t - b.t);
  for (const x of all) 'in' in x ? w.input(x.in, x.t * 1000) : w.output(x.out, x.t * 1000);
  const dialogs = f.dialogs?.map(([at, over]) => ({ at: at * 1000, over: over * 1000 }));
  return w.refusal({ ...(f.prompts ? { prompts: f.prompts.map((t) => t * 1000) } : {}), ...(dialogs ? { dialogs } : {}) }, 100_000);
}

/** What Claude Code shows for a permission, and the prompt box that comes back after it. */
const ASKS = '\r\nDo you want to proceed?\r\n \u276f 1. Yes\r\n   2. No\r\n\r\n Esc to cancel \u00b7 Tab to amend';
const PROMPT = '\r\nDone.\r\n\u2500\u2500\u2500\u2500\r\n\u276f \r\n\u2500\u2500\u2500\u2500\r\n  ? for shortcuts';
const TEXT = 'text may stand in the prompt';

/** A prompt at 1 s, a dialog that a hook tells of at 10 s and that is drawn at 11 s, these keys, and a tool that ran at 30 s. */
const dialog = (keys: [number, string][], more: { dialogs?: [number, number][]; output?: [number, string][] } = {}) =>
  after(keys, { prompts: [1], dialogs: more.dialogs ?? [[10, 30]] }, more.output ?? [[11, ASKS], [31, PROMPT]]);

test('AT-4 the keys that answered a dialog are no text in the prompt', () => {
  const [up, down, tab, back] = ['\x1b[A', '\x1b[B', '\t', '\x1b[Z'];
  assert.equal(dialog([[12, '\r']]), undefined, 'Enter');
  assert.equal(dialog([[12, '2']]), undefined, 'a digit');
  assert.equal(dialog([[12, '\x1b']]), undefined, 'Esc');
  assert.equal(dialog([[12, down], [13, up], [14, tab], [15, '\r']]), undefined, 'arrows and Tab before it');
  assert.equal(dialog([[12, down], [13, 'use 3 s'], [14, '4'], [15, '\r']]), undefined, 'text in a field of it, ended by Enter');
  assert.equal(dialog([[12, back], [13, '\r']]), undefined);
  assert.equal(dialog([[12, down], [13, back]]), undefined, 'Shift+Tab answers some dialogs');
  assert.equal(dialog([[8, back], [40, back]]), undefined, 'Shift+Tab puts no text anywhere');
  assert.equal(dialog([[12, '1']], { output: [[5, ASKS], [6, PROMPT], [11, ASKS], [31, PROMPT]] }), undefined, 'the words were there before');
  assert.equal(dialog([[12, '1']], { output: [[9.9, ASKS], [31, PROMPT]] }), undefined, 'drawn a moment before the hook wrote it down');
});

test('AT-4 any other key around a dialog may stand in the prompt', () => {
  const down = '\x1b[B';
  const bad: [string, [number, string][]][] = [
    ['typed before it', [[5, 'half'], [12, '\r']]],
    ['typed before it was drawn', [[10.5, '1']]],
    ['typed before it was drawn, then answered', [[10.5, 'a'], [12, '\r']]],
    ['text it does not take', [[12, 'half'], [13, '\r']]],
    ['text with no Enter', [[12, down], [13, 'half']]],
    ['text and Esc', [[12, down], [13, 'half'], [14, '\x1b']]],
    ['text and Esc, then Enter', [[12, down], [13, 'half'], [14, '\x1b'], [15, '\r']]],
    ['typed ahead while the tool runs', [[12, '1'], [20, 'half']]],
    ['one digit ahead while the tool runs', [[12, '1'], [20, '1']]],
    ['a digit after Shift+Tab, which can answer it', [[12, '\x1b[Z'], [13, '1']]],
    ['typed after it was over', [[12, '\r'], [40, 'half']]],
    ['answered after it was over', [[35, '1']]],
  ];
  for (const [what, keys] of bad) assert.equal(dialog(keys), TEXT, what);
  assert.equal(dialog([[12, '1']], { dialogs: [] }), TEXT, 'no hook told of it');
  assert.equal(dialog([[12, '1']], { output: [[31, PROMPT]] }), TEXT, 'nothing was drawn');
  assert.equal(dialog([[12, '1']], { output: [[5, ASKS], [6, PROMPT], [31, PROMPT]] }), TEXT, 'one from before was drawn');
  assert.equal(dialog([[14, '1']], { output: [[11, ASKS], [13, PROMPT]] }), TEXT, 'it was gone when the key came');
  assert.equal(dialog([[9.7, '1']], { output: [[9.5, ASKS], [31, PROMPT]] }), TEXT, 'before the hook told of it');
  assert.equal(dialog([[35, '1']], { output: [[11, ASKS]] }), TEXT, 'after a tool ran');
});

test('AT-4 several dialogs in one turn each have their own keys', () => {
  const output: [number, string][] = [[11, ASKS], [13, 'Running'], [21, ASKS], [23, PROMPT]];
  const two: [number, number][] = [[10, 15], [20, 25]];
  assert.equal(dialog([[12, '1'], [22, '2']], { dialogs: two, output }), undefined);
  assert.equal(dialog([[22, '2']], { dialogs: two, output }), undefined, 'the first was allowed from elsewhere');
  assert.equal(dialog([[12, '1'], [17, 'x'], [22, '2']], { dialogs: two, output }), TEXT, 'between them');
  assert.equal(dialog([[12, '2'], [22, '1']], { dialogs: [[10, 25], [20, 25]], output }), undefined, 'the first was denied: nothing ran');
  assert.equal(dialog([[12, '\r'], [13, '1']], { dialogs: [[10, 25], [11.5, 25]], output: [...output, [12.5, ASKS]] }), TEXT, 'two at once: which one took the key is not known');
});

test('AT-4 a terminal nobody typed into, or whose text was sent as a prompt, is free', () => {
  assert.equal(after([]), undefined);
  assert.equal(after([[1, 'fix it'], [2, '\r']], { prompts: [3] }), undefined);
  assert.equal(after([[1, 'fix it'], [2, '\r'], [40, '\r']], { prompts: [3] }), undefined, 'Enter in an empty prompt, or on a dialog');
});

test('AT-4 text that may stand in the prompt refuses', () => {
  const text = 'text may stand in the prompt';
  assert.equal(after([[1, 'half']]), text);
  assert.equal(after([[1, 'fix it'], [2, '\r']]), text, 'no prompt came of it');
  assert.equal(after([[1, 'fix it'], [2, '\r'], [4, 'h']], { prompts: [3] }), text, 'typed after it');
  assert.equal(after([[1, 'draft'], [9, '\r']], { prompts: [3] }), text, 'that Enter answered a dialog');
  assert.equal(after([[1, 'pasted\r']], { prompts: [3] }), text, 'a paste with a line end is not sent');
  for (const key of ['\x1b[A', '\x1b', '\t', ' ', '\x7f', '\x15', '\x1b\r', '\x1b[13;2u', '\x1b[<0;5;5M']) assert.equal(after([[1, key]], { prompts: [0.5] }), text, JSON.stringify(key));
  assert.equal(after([[1, 'x'], [2, '\x13'], [3, 'fix'], [4, '\r']], { prompts: [5] }), 'text was put aside');
});

test('AT-4 what a terminal says of itself is no typing', () => {
  const own = ['\x1b[I', '\x1b[O', '\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[12;40R', '\x1b[0n', '\x1b[?2026;2$y', '\x1b[?0u', '\x1b]11;rgb:0000/0000/0000\x1b\\', '\x1b]10;rgb:ffff/ffff/ffff\x07', '\x1bP>|xterm.js(6.0.0)\x1b\\', '\x1b[<64;10;5M', '\x1b[<35;10;5M'];
  for (const r of own) assert.equal(after([[1, r]]), undefined, JSON.stringify(r));
  assert.equal(after([[1, own.join('')]]), undefined);
  assert.notEqual(after([[1, `${own[0]}a`]]), undefined);
});

test('AT-4 a terminal that still draws, or shows a dialog, refuses', () => {
  assert.equal(after([], {}, [[100 - QUIET_OUTPUT_MS / 1000 + 0.1, 'x']]), 'the terminal is busy');
  assert.equal(after([], {}, [[60, '\x1b[2mEsc\x1b[1Cto\x1b[1Ccancel\x1b[0m']]), 'a dialog is open');
  assert.equal(after([], {}, [[60, 'Esc to '], [61, 'cancel']]), 'a dialog is open', 'in two pieces');
  assert.equal(after([], {}, [[60, ASKS]]), 'a dialog is open');
  assert.equal(after([], {}, [[60, ' ❯ 1. Yes\r\n   2. No\r\n\r\n ctrl+g to edit in Vim']]), 'a dialog is open', 'the approval of a plan has another last line');
  assert.equal(after([], {}, [[60, `Claude: ${PROMPT}`], [61, ASKS]]), 'a dialog is open');
  assert.equal(after([], { prompts: [50] }, [[40, 'Esc to cancel'], [60, 'done']]), undefined, 'it was there before the last prompt');
  assert.equal(after([], { prompts: [30] }, [[40, 'Esc to cancel'], [60, 'done']]), 'a dialog is open', 'nothing says that it was answered');
});

test('AT-4 words of a dialog that are not in the last lines, or in a sentence, do not block', () => {
  assert.equal(after([], {}, [[40, ASKS], [60, PROMPT]]), undefined);
  assert.equal(after([], {}, [[60, 'I added the hint "Esc to cancel" to the form.']]), undefined);
  assert.equal(after([], {}, [[60, `❯ 1. fix the parser\r\n  2. and its test${PROMPT}`]]), undefined, 'a prompt that is a list');
  assert.equal(after([], {}, [[60, '❯ 1. fix the parser']]), undefined);
  assert.equal(after([], {}, [[60, `❯ 1. fix it\r\n  2. test it${'\r\nand so on'.repeat(12)}`]]), undefined);
});

test('AT-4 no escape sequence hides a dialog, however it ends or is cut in two', () => {
  const foot = 'Do you want to proceed? \u276f 1. Yes  Esc to cancel';
  for (const end of ['\x07', '\x1b\\'])
    for (const open of ['\x1b]8;;http://x', '\x1b]0;title', '\x1bPq1', '\x1b^note', '\x1b_app', '\x1bXsos'])
      assert.equal(after([], {}, [[60, `${open}${end} ${foot} \x1b]0;later\x07 ${open}${end}`]]), 'a dialog is open', JSON.stringify([open, end]));
  // Inside the words, whole or in two pieces, and one that never ends.
  for (const seq of ['\x1b]0;t\x1b\\', '\x1b]0;t\x07', '\x1b_x\x1b\\', '\x1b[1C', '\x1b7', '\x1b(B'])
    for (let i = 0; i <= seq.length; i++) assert.equal(after([], {}, [[60, `Esc to${seq.slice(0, i)}`], [61, `${seq.slice(i)}cancel`]]), 'a dialog is open', JSON.stringify([seq, i]));
  assert.equal(after([], {}, [[60, `\x1b]0;never ends ${foot}`]]), 'a dialog is open');
  // What a sequence carries is not shown.
  for (const end of ['\x07', '\x1b\\']) assert.equal(after([], {}, [[60, `\x1b]0;Esc to cancel${end}done`]]), undefined);
});

test('AT-4 a clock that was set back does not leave the terminal busy', () => {
  const w = new IdleWatch();
  w.output('x', 3_600_000);
  assert.equal(w.refusal({}, 10_000), undefined);
});

test('AT-5 only one line of plain ASCII that starts with a letter or digit can be typed', () => {
  assert.ok(plainLine('Strand: news.'));
  for (const l of ['', '/clear', '!ls', '#x', '@a', ' x', 'a\n', 'a\rb', 'a\x1b[A', 'é', 'a\u202e', 'a'.repeat(801)]) assert.equal(plainLine(l), false, JSON.stringify(l));
});

const askFor = (s: { sessionId: string }, text?: string, more: object = {}) => ({ sessions: [{ sessionId: s.sessionId }], beadIds: ['b-1'], ...(text === undefined ? {} : { text }), ...more });

test('AT-4 typeIdle types into the one session, and its own line needs a prompt after it', () => {
  let now = 1_000_000;
  const ptys: RecordingPty[] = [];
  const t = new Terminals({ spawn: () => (ptys.push(new RecordingPty()), ptys.at(-1)!), nodePath: 'N', cliPath: 'C', maxSessions: 5, now: () => now, env: {} });
  const cwd = tmpDir('strand-repo-');
  const a = t.start({ beadId: 'b-1', mode: 'work', cwd });
  t.start({ beadId: 'b-2', mode: 'work', cwd });
  const chat = t.start({ chat: { kind: 'workspace', scope: 'workspace' }, mode: 'start', cwd });
  assert.throws(() => t.typeIdle(askFor(a, '/clear')), TerminalInputError);
  assert.equal(t.typeIdle(askFor({ sessionId: 'nobody' }, 'x')), 'no such session');
  assert.equal(t.typeIdle({ ...askFor(chat, 'x'), beadIds: ['workspace', ''] }), 'no such session');
  assert.equal(t.typeIdle({ ...askFor(a, 'x'), beadIds: ['b-2'] }), 'another bead');
  assert.equal(t.typeIdle(askFor(a)), undefined, 'asked only');
  assert.deepEqual(ptys.map((p) => p.written), [[], [], []]);
  assert.equal(t.typeIdle({ ...askFor(a, 'news'), beadIds: ['b-9', 'b-1'] }), undefined);
  assert.deepEqual(ptys.map((p) => p.written), [['news\r'], [], []]);
  assert.equal(t.typeIdle(askFor(a, 'news', { prompts: [now - 1] })), 'text may stand in the prompt');
  now += 10;
  assert.equal(t.typeIdle(askFor(a, 'more', { prompts: [now] })), undefined);
  t.kill(a.id);
  assert.equal(t.typeIdle(askFor(a, 'more', { prompts: [now] })), 'no such session');
});

test('AT-4 of the terminals a session may be in, the one that runs it is found, or none', () => {
  let now = 1_000_000;
  const ptys: RecordingPty[] = [];
  const t = new Terminals({ spawn: () => (ptys.push(new RecordingPty()), ptys.at(-1)!), nodePath: 'N', cliPath: 'C', maxSessions: 9, now: () => now, env: {} });
  const cwd = tmpDir('strand-repo-');
  const first = t.start({ beadId: 'b-1', mode: 'work', cwd });
  const A = first.sessionId;
  now += 1000;
  const cleared = now; // B took over from A in the first terminal.
  now += 1000;
  const second = t.start({ beadId: 'b-2', mode: 'resume', sessionId: A, cwd });
  const B = '22222222-2222-4222-8222-222222222222';
  const ofB = { sessions: [{ sessionId: B }, { sessionId: A, before: cleared }], beadIds: ['b-1', 'b-3'], text: 'for B' };
  assert.equal(t.typeIdle(ofB), undefined);
  assert.equal(t.typeIdle({ ...askFor({ sessionId: A }, 'for A'), beadIds: ['b-2'] }), undefined);
  assert.deepEqual(ptys.map((p) => p.written), [['for B\r'], ['for A\r']]);
  // B itself was resumed in a third: that one runs it, and the first has moved on.
  now += 1000;
  const third = t.start({ beadId: 'b-3', mode: 'resume', sessionId: B, cwd });
  assert.equal(t.typeIdle(ofB), undefined);
  assert.deepEqual(ptys[2]!.written, ['for B\r']);
  ptys[2]!.exit(0);
  assert.equal(t.typeIdle(ofB), 'no such session', 'it ended a moment ago: not the terminal before it');
  assert.ok(second.id && third.id);
  assert.deepEqual(ptys[0]!.written, ['for B\r']);
});

test('typeIdle over the pipe: a session cannot ask for it, and a host without it is no error', async (t) => {
  const r = await hostRig(t);
  const s = await r.start('b-1');
  const ht = new HostTerminals({ configDir: tmpDir('strand-cfg-'), root: '.', env: {}, find: async () => r.control, ensure: async () => r.control });
  t.after(() => ht.close());
  assert.equal(await ht.typeIdle(askFor(s)), undefined);
  assert.deepEqual(s.pty.written, [], 'asked only');
  assert.equal(await ht.typeIdle(askFor(s, 'news')), undefined);
  assert.deepEqual(s.pty.written, ['news\r']);
  assert.equal(await ht.typeIdle(askFor(s, 'news')), TEXT);
  assert.equal(await ht.typeIdle(askFor(s)), TEXT);
  await assert.rejects(ht.typeIdle(askFor(s, '/clear')), /not a plain line/);
  // The times of the dialogs reach the watch: the key was an answer, and only the last output holds the line back.
  const other = await r.start('b-2');
  other.pty.show(ASKS);
  const shownAt = Date.now();
  await ht.write((await ht.liveFor('b-2'))!.id, '1');
  const asked = { ...askFor(other), beadIds: ['b-2'] };
  assert.equal(await ht.typeIdle(asked), TEXT);
  assert.equal(await ht.typeIdle({ ...asked, dialogs: [{ at: shownAt - 60_000, over: Date.now() + 1000 }] }), BUSY);
  const mine = await r.as(s);
  assert.equal((await mine.request('typeIdle', askFor(s, 'x'))).ok, false);
  const good = askFor(s, 'x');
  for (const bad of [{ sessions: undefined }, { sessions: [] }, { sessions: 'x' }, { sessions: [3] }, { sessions: [{ sessionId: 3 }] }, { sessions: [{ sessionId: 'x', before: 'y' }] }, { beadIds: [] }, { beadIds: [3] }, { beadIds: 'b-1' }, { prompts: 'x' }, { prompts: ['x'] }, { dialogs: 'x' }, { dialogs: [null] }, { dialogs: [{ at: 1 }] }, { text: 3 }, { more: 1 }])
    assert.equal((await r.control.request('typeIdle', { ...good, ...bad })).code, 'invalid', JSON.stringify(bad));
  const older = { ...r.control, closed: false, protocol: r.control.protocol, request: async () => ({ id: 1, ok: false, code: 'invalid', error: 'unknown op' }), close() {} };
  const old = new HostTerminals({ configDir: tmpDir('strand-cfg-'), root: '.', env: {}, find: async () => older as never, ensure: async () => older as never });
  t.after(() => old.close());
  assert.equal(await old.typeIdle(askFor(s, 'news')), 'an older session host');
});

test('AT-4 in a real terminal an ordinary session is told once Claude waits, and never into half-typed text', async (ctx) => {
  const loaded = await loadNodePty();
  if ('error' in loaded) return ctx.skip(`node-pty unavailable: ${loaded.error}`);
  const DOWN = '\x1b[B';
  /** The prompt (what the turn does, in stand-in-claude.ts), the keys, each after what it waits for, and whether the news is typed at the end. */
  const cases: [string, string, [after: string, key: string][], boolean][] = [
    ['a prompt', 'x', [], true],
    ['an answer with the words of a dialog', 'words', [], true],
    ['a plan by Enter', 'plan', [['ASKS', '\r']], true],
    ['a plan by a digit, Shift+Tab before', 'plan', [['SENT', '\x1b[Z'], ['ASKS', '1']], true],
    ['several permissions', 'permission slow permission', [['ASKS', '1'], ['ASKS', '\r']], true],
    ['a permission denied', 'permission', [['ASKS', DOWN], ['', '\r']], true],
    ['a question with typed text', 'question', [['ASKS', DOWN], ['', DOWN], ['', 'use'], ['', ' 3'], ['', '\r']], true],
    ['Esc', 'permission', [['ASKS', '\x1b']], false],
    ['half-typed text after the turn', 'plan', [['ASKS', '1'], ['Done.', 'half']], false],
    ['half-typed text before the dialog', 'slow permission', [['RUNS', 'half'], ['ASKS', '\r']], false],
    ['half-typed text before the dialog is drawn', 'permission', [['HOOK', '1'], ['ASKS', '\r']], false],
    ['half-typed text while the tool runs', 'permission slow', [['ASKS', '1'], ['RUNS', '1']], false],
  ];
  const cli = join(import.meta.dirname, 'fixtures', 'stand-in-claude.ts');
  await Promise.all(
    cases.map(async ([what, prompt, keys, told]) => {
      const trackerDir = tmpDir('strand-idle-');
      const id = randomUUID();
      recordStart(trackerDir, { sessionId: id, beadId: 'b-1' });
      const t = new Terminals({ spawn: loaded.spawn, nodePath: process.execPath, cliPath: cli, maxSessions: 1, env: { ...baseEnv(), STAND_IN_DIR: trackerDir, STAND_IN_ID: id } });
      const s = t.start({ beadId: 'b-1', mode: 'work', cwd: trackerDir, cols: 200, rows: 40 });
      ctx.after(() => t.killAll());
      let out = '';
      let from = 0;
      t.attach(s.id, (d) => (out += d.toString('utf8')), () => {});
      const wait = async (text: string) => {
        for (const end = Date.now() + 30_000; !out.includes(text, from); await sleep(20)) if (Date.now() > end) assert.fail(`${what}: no ${text} in ${JSON.stringify(out)}`);
        from = out.indexOf(text, from) + text.length;
      };
      /** As the app asks: only when the hooks say that Claude waits. */
      const ask = (text: string): string | undefined => {
        const e = entryFor(trackerDir, id)!;
        if (e.needsYou === undefined || dialogWaits(e)) return 'at work';
        const dialogs = e.dialogs?.map((d) => ({ at: Date.parse(d.at), over: Date.parse(d.over!) }));
        return t.typeIdle(askFor(s, text, { prompts: [Date.parse(e.prompt!.at)], ...(dialogs ? { dialogs } : {}) }));
      };
      await wait('READY');
      for (const c of prompt) t.write(s.id, c);
      t.write(s.id, '\r');
      for (const [after, key] of keys) {
        await wait(after);
        await sleep(200);
        assert.notEqual(ask('EARLY'), undefined, what);
        t.write(s.id, key);
      }
      await wait('? for shortcuts');
      await sleep(QUIET_OUTPUT_MS + 300);
      const why = ask('NEWS');
      assert.equal(why === undefined, told, `${what}: ${why} ${JSON.stringify(out)}`);
      if (told) await wait('SENT<NEWS>');
      assert.doesNotMatch(out, /EARLY/, what);
      t.killAll();
    }),
  );
});
