import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { buildCtx, type Ctx } from '../src/cli/ctx.ts';
import { Model, type BeadDetail } from '../src/cockpit/model.ts';
import { Beads } from '../src/core/bd.ts';
import { run } from '../src/core/exec.ts';
import { markNeedsYou, recordEnd, recordStart } from '../src/core/sessions.ts';
import { editKey, editOf, type Edit } from '../src/tui/edit.ts';
import { KeyReader, type Key } from '../src/tui/keys.ts';
import { lookOf, terminalProblem } from '../src/tui/screen.ts';
import { createSource, type Source } from '../src/tui/source.ts';
import { BINDINGS, VIEWS, initialState, update, type Effect, type Event, type Opened, type State } from '../src/tui/state.ts';
import { cleanLine, cleanText, lineText, pad, toAnsi, truncate, width, wrap } from '../src/tui/text.ts';
import { render, rowsOf } from '../src/tui/views.ts';
import { seedDemo } from '../scripts/seed-demo.ts';
import { baseEnv } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

const root = resolve(import.meta.dirname, '..');
const hasBd = await run('bd', ['--version']).then((r) => r.code === 0, () => false);
const skip = hasBd ? false : 'bd not on PATH';

/* ---------- text ---------- */

test('control, escape and bidi characters in bead text never reach the terminal', () => {
  const evil = 'a\x1b]0;title\x07b\x1b[31mc\x9b2Jd\u202ee\u2066f\x00g\rh\u2028i\ud800';
  const clean = cleanText(evil);
  assert.doesNotMatch(clean.replaceAll('\n', ''), /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069\u2028\u2029]/u);
  assert.match(clean, /^a\ufffd\]0;title\ufffdb/, 'what is hidden elsewhere shows here');
  const line = toAnsi([evil, [evil, 'warn']], 200, { color: true, unicode: true });
  assert.doesNotMatch(line.replace(/\x1b\[(?:33|0)m/g, ''), /[\p{Cc}\u202e]/u, 'only our own colours are sequences');
  assert.equal(cleanLine('one\r\ntwo\tthree'), 'one two  three');
});

test('width counts wide characters, emoji and combining marks as a terminal does', () => {
  for (const [s, n] of [['abc', 3], ['日本', 4], ['e\u0301', 1], ['👍🏽', 2], ['👨‍👩‍👧', 2], ['🇫🇷', 2], ['é', 1], ['한글', 4], ['…', 1]] as const) assert.equal(width(s), n, s);
  assert.equal(truncate('日本語', 4), '日…');
  assert.equal(truncate('abc', 3), 'abc');
  assert.equal(pad('日本語', 4), '日… ', 'filled to the exact width');
});

test('wrap breaks between words, keeps indents, and cuts a word that is too long', () => {
  assert.deepEqual(wrap('one two three', 8), ['one two', 'three']);
  assert.deepEqual(wrap('- alpha beta', 8), ['- alpha', '  beta']);
  assert.deepEqual(wrap('abcdefghij', 4), ['abcd', 'efgh', 'ij']);
  assert.deepEqual(wrap('a\n\nb', 10), ['a', '', 'b']);
  for (const l of wrap('日本語 '.repeat(20), 11)) assert.ok(width(l) <= 11);
});

test('NO_COLOR and a locale without UTF-8 change the look, not the layout', () => {
  assert.deepEqual(lookOf({ NO_COLOR: '1', LANG: 'C.UTF-8' }, 'linux'), { color: false, unicode: true });
  assert.deepEqual(lookOf({ LANG: 'C' }, 'linux'), { color: true, unicode: false });
  assert.deepEqual(lookOf({ LANG: 'en_GB.UTF-8', LC_ALL: 'POSIX' }, 'linux'), { color: true, unicode: false });
  assert.deepEqual(lookOf({}, 'win32'), { color: true, unicode: true });
  assert.doesNotMatch(toAnsi([['x', 'good'], ['y', 'accent']], 9, { color: false, unicode: true }), /\x1b/);
  assert.equal(toAnsi(['a · 日 ●'], 20, { color: false, unicode: false }), 'a - ?? *');
});

/* ---------- keys ---------- */

const keys = (...chunks: string[]): Key[] => {
  const r = new KeyReader();
  return chunks.flatMap((c) => r.push(c));
};
const names = (...chunks: string[]) => keys(...chunks).map((k) => k.name);

test('keys: arrows in both forms, also when split across reads', () => {
  assert.deepEqual(names('\x1b[A\x1bOB\x1b[5~\x1b[Zq'), ['up', 'down', 'pgup', 'shift-tab', 'q']);
  assert.deepEqual(names('\x1b', '[A'), ['up']);
  assert.deepEqual(names('\x1b[', 'A'), ['up']);
  assert.deepEqual(names('\r\t\x7f\x03\x1a日'), ['enter', 'tab', 'backspace', 'ctrl-c', 'ctrl-z', '日']);
  assert.deepEqual(names('\x1b[<0;1;1M\x1b]11;rgb:0/0/0\x07x'), ['x'], 'mouse reports and answers to queries are no keys');
});

test('keys: a lone Escape is a key only once nothing follows; a cut sequence is never typed', () => {
  const r = new KeyReader();
  assert.deepEqual(r.push('\x1b'), []);
  assert.ok(r.waitMs! <= 150);
  assert.deepEqual(r.flush(), [{ name: 'esc' }]);
  assert.deepEqual(r.push('\x1b[1'), []);
  assert.deepEqual(r.flush(), []);
  assert.deepEqual(r.push('a'), [{ name: 'a' }]);
});

test('keys: a paste is one key, whatever it holds and however it is split', () => {
  assert.deepEqual(keys('\x1b[200~qy\r', '\x03n\x1b[20', '1~z'), [{ name: 'paste', text: 'qy\r\x03n' }, { name: 'z' }]);
});

test('text entry: typing, moving, deleting and pasting', () => {
  const o = { multi: true, cols: 10 };
  const type = (e: Edit, ...k: (string | Key)[]) => k.reduce<Edit>((x, n) => editKey(x, typeof n === 'string' ? { name: n } : n, o) ?? assert.fail(String(n)), e);
  assert.deepEqual(type(editOf('a👨‍👩‍👧'), 'backspace'), { text: 'a', pos: 1 }, 'an emoji goes as one');
  assert.deepEqual(type(editOf('ab'), 'left', 'x', 'home', 'delete'), { text: 'xb', pos: 0 });
  assert.deepEqual(type(editOf('one two'), 'ctrl-w'), { text: 'one ', pos: 4 });
  assert.deepEqual(type(editOf('ab\ncd'), 'up', 'end', 'enter'), { text: 'ab\n\ncd', pos: 3 });
  assert.equal(type(editOf(), { name: 'paste', text: 'a\r\nb\x1b[31m\x07' }).text, 'a\nb');
  assert.equal(editKey(editOf(), { name: 'paste', text: 'a\nb\n' }, { multi: false, cols: 9 })!.text, 'a b');
  assert.equal(editKey(editOf(), { name: 'enter' }, { multi: false, cols: 9 }), undefined);
});

test('without a terminal, or with TERM=dumb, it says so', () => {
  const tty = { isTTY: true };
  assert.match(terminalProblem({ stdin: tty, stdout: {} }, { TERM: 'xterm' }, 'linux')!, /needs a terminal/);
  assert.match(terminalProblem({ stdin: {}, stdout: tty }, { TERM: 'xterm' }, 'linux')!, /needs a terminal/);
  assert.match(terminalProblem({ stdin: tty, stdout: tty }, { TERM: 'dumb' }, 'linux')!, /TERM is dumb/);
  assert.equal(terminalProblem({ stdin: tty, stdout: tty }, { TERM: 'xterm' }, 'linux'), undefined);
  assert.equal(terminalProblem({ stdin: tty, stdout: tty }, {}, 'win32'), undefined, 'Windows sets no TERM');
});

/** A bead in Specify, open in the TUI, without a tracker. */
const opened = (more: Partial<BeadDetail> = {}): Opened => ({
  detail: {
    id: 'x-1', title: 'A bead', status: 'in_progress', stage: 'specify', type: 'task', priority: 1, labels: [], blockedBy: [], criteria: [{ text: 'It works', check: 'npm test', done: false }],
    specProblems: [], sessions: [], comments: [], relations: { children: [], blockedBy: [], blockers: [], blocks: [], related: [], discoveredFrom: [], spawned: [] }, description: 'As a user, I want it.', acceptance: '- [ ] It works (check: npm test)',
    design: 'The spec', specFormat: 'checklist', version: 'v1', editable: true, criteriaChanged: false, ...more,
  } as unknown as BeadDetail,
  terminals: [],
});
class Pure {
  s: State;
  effects: Effect[] = [];
  constructor(cols = 80, rows = 24, o: Opened = opened()) {
    this.s = { ...initialState(cols, rows), loading: false, bead: { id: 'x-1', tab: 'story', top: 0 } };
    this.send({ type: 'opened', id: 'x-1', opened: o }, { type: 'painted' });
  }
  send(...es: Event[]): this {
    for (const e of es) {
      const step = update(this.s, e);
      this.s = step.state;
      this.effects.push(...step.effects);
    }
    return this;
  }
  keys(...ks: string[]): this {
    for (const name of ks) this.send({ type: 'key', key: { name } }, { type: 'painted' });
    return this;
  }
  burst(...ks: string[]): this {
    return this.send(...ks.map((name): Event => ({ type: 'key', key: { name } })), { type: 'painted' });
  }
  read(more: Partial<BeadDetail>): this {
    return this.send({ type: 'opened', id: 'x-1', opened: opened(more) }, { type: 'painted' });
  }
  get over(): string | undefined {
    return this.s.over?.kind;
  }
  /** What the terminal shows: every line cut to its width. */
  get screen(): string {
    return render(this.s).lines.map((l) => truncate(lineText(l), this.s.cols).trimEnd()).join('\n');
  }
}

test('a spec that changes while it is open is said so, and must be looked at again before a', () => {
  const p = new Pure().keys('tab');
  p.read({ version: 'v2', acceptance: '- [ ] Something else (check: true)', criteria: [{ text: 'Something else', check: 'true', done: false }] as never });
  assert.match(p.screen, /The criteria changed while you had this bead open/);
  p.keys('a');
  assert.equal(p.over, undefined, 'no question about a text not looked at');
  assert.match(p.screen, /changed/);
  p.keys('a');
  assert.equal(p.over, 'confirm', 'that a showed it again');
  p.keys('n');

  p.read({ version: 'v3', acceptance: '- [ ] Something else (check: true)', design: 'Another spec' });
  p.keys('down', 'a');
  assert.equal(p.s.bead!.tab, 'spec', 'a scroll in another tab is no look at the spec');
  p.keys('a');
  assert.equal(p.over, 'confirm');

  // It changes under the question: the question goes.
  p.read({ version: 'v4', acceptance: '- [ ] Something else (check: true)', design: 'Another spec', description: 'As someone else' });
  assert.equal(p.over, undefined);
  assert.match(p.screen, /The story changed/);
  p.keys('y');
  assert.deepEqual(p.effects, []);
});

test('a look by scrolling or by opening the tab is enough; a comment or a label does not nag', () => {
  const p = new Pure().keys('tab');
  p.read({ version: 'v2', acceptance: '- [ ] Other (check: true)' }).keys('down', 'a');
  assert.equal(p.over, 'confirm');
  p.keys('n').read({ version: 'v3', acceptance: '- [ ] Other (check: true)', design: 'New' }).keys('tab', 'a');
  assert.equal(p.over, 'confirm');

  const q = new Pure().keys('tab').read({ version: 'v2', comments: [{ id: 1, text: 'hi', author: 'a', created_at: '2026-01-01T00:00:00Z' }] as never, labels: ['x'], priority: 0 });
  assert.doesNotMatch(q.screen, /changed/);
  q.keys('a');
  assert.equal(q.over, 'confirm');
  const r = new Pure(80, 24, opened({ planApprovedAt: '2026-01-01T00:00:00Z', stage: 'build' })).read({ planApprovedAt: '2026-01-01T00:00:00Z', stage: 'build', version: 'v2', acceptance: 'x' });
  assert.doesNotMatch(r.screen, /while you had this bead open/, 'approved: ticking criteria is no news');
});

test('a key typed before its question was on screen does not answer it', () => {
  const p = new Pure().burst('a', 'a', 'y');
  assert.deepEqual(p.effects, []);
  p.keys('tab', 'shift-tab').keys('a');
  assert.equal(p.over, 'confirm');
  p.keys('y');
  assert.equal(p.effects.length, 1);

  const q = new Pure().keys('tab').burst('a', 'y');
  assert.deepEqual(q.effects, []);
  q.send({ type: 'ask', title: 'Sure?', lines: ['x'], yes: 'start', effect: { do: 'start', id: 'x-1', start: { mode: 'work' }, sure: true } }, { type: 'key', key: { name: 'y' } });
  assert.deepEqual(q.effects, []);
  q.send({ type: 'painted' }).keys('y');
  assert.equal(q.effects.length, 1);

  const f = new Pure().keys('c', 'h', 'i').burst('esc', 'y');
  assert.equal(f.over, 'discard', 'the text is still there');
  f.keys('y');
  assert.equal(f.over, undefined);
});

test('at the least size a question shows its keys and its warning, and a long failure is read in full', () => {
  const warn = 'Build is at the limit (3 of 3).';
  const p = new Pure(40, 12, opened({ wipWarning: warn, title: 'A long title that says a good deal more than fits on the one line of a small terminal, twice over' })).keys('tab', 'a');
  assert.equal(p.over, 'confirm');
  assert.match(p.screen.split('\n').at(-1)!, /y approve {2}n cancel/);
  assert.ok(p.screen.includes('Build is at the limit'), p.screen);
  const text = 'This bead changed since you opened it. Not approved. Check the newer spec, then approve again.';
  for (const [cols, rows] of [[40, 12], [60, 14], [80, 24]] as const) {
    const q = new Pure(cols, rows).keys('tab').send({ type: 'failed', text });
    assert.ok(q.screen.replace(/\s+/g, ' ').includes(text), q.screen);
    assert.equal(render(q.s).lines.length, rows);
    const n = new Pure(cols, rows).keys('c', 'x').send({ type: 'failed', text });
    assert.ok(n.screen.replace(/\s+/g, ' ').includes(text), n.screen);
  }
});

test('a long spec costs a key press little, whatever its script', () => {
  for (const [what, text] of [['accents', 'wörd anöther \u2014 thing '.repeat(2400)], ['no spaces', '日本語'.repeat(16_000)]] as const) {
    const p = new Pure(80, 24, opened({ design: text })).keys('tab', 'tab');
    const t0 = performance.now();
    for (let i = 0; i < 20; i++) p.keys('down');
    const ms = (performance.now() - t0) / 20;
    assert.ok(ms < 40, `${what}: ${ms.toFixed(0)} ms a key`);
  }
  assert.deepEqual(wrap('日本語日本語', 5), ['日本', '語日', '本語']);
});

/* ---------- the views and actions, on a seeded tracker ---------- */

/** The TUI without a terminal: keys in, effects run by the real source, the screen as text. */
class Driver {
  s: State;
  readonly source: Source;
  started: string[][] = [];
  constructor(source: Source, cols = 80, rows = 24) {
    this.source = source;
    this.s = initialState(cols, rows);
  }
  async event(e: Event): Promise<void> {
    const step = update(this.s, e);
    this.s = step.state;
    for (const f of step.effects) await this.effect(f);
  }
  async effect(f: Effect): Promise<void> {
    if (f.do === 'refresh') await this.load();
    else if (f.do === 'open') await this.event({ type: 'opened', id: f.id, opened: await this.source.open(f.id) });
    else if (f.do !== 'redraw' && f.do !== 'suspend' && f.do !== 'quit') {
      const r = await this.source.run(f);
      if ('args' in r) {
        this.started.push(r.args);
        await this.event({ type: 'done', text: 'ended' });
      } else await this.event(r);
      await this.load();
    }
  }
  async load(): Promise<void> {
    await this.event({ type: 'data', data: await this.source.load() });
  }
  /** Each key with the frame after it, as a person types. */
  async keys(...ks: string[]): Promise<void> {
    for (const name of ks) {
      await this.event({ type: 'key', key: { name } });
      await this.event({ type: 'painted' });
    }
  }
  /** Keys that came in one read: no frame between them. */
  async burst(...ks: string[]): Promise<void> {
    for (const name of ks) await this.event({ type: 'key', key: { name } });
    await this.event({ type: 'painted' });
  }
  async reread(id: string): Promise<void> {
    await this.effect({ do: 'open', id });
    await this.event({ type: 'painted' });
  }
  async text(s: string): Promise<void> {
    await this.event({ type: 'key', key: { name: 'paste', text: s } });
  }
  /** Select the row of an epic, a milestone or a bead under one, by its key. */
  async on(view: '2' | '3', key: string): Promise<void> {
    await this.keys(view, 'home');
    for (let i = 0; i < 80 && this.s.lists[this.s.view].key !== key; i++) await this.keys('down');
    assert.equal(this.s.lists[this.s.view].key, key);
  }
  async open(id: string): Promise<void> {
    await this.keys('1', 'home');
    if (this.s.filter.hideClosed) await this.keys('x');
    for (let i = 0; i < 50 && this.s.lists.board.key !== id; i++) await this.keys('down');
    assert.equal(this.s.lists.board.key, id);
    await this.keys('enter');
  }
  get screen(): string {
    return render(this.s).lines.map((l) => lineText(l).trimEnd()).join('\n');
  }
}

/** Counts the bd calls of a refresh. */
class CountingBeads extends Beads {
  calls: string[] = [];
  override async listAll() {
    this.calls.push('listAll');
    return super.listAll();
  }
  override async show(id: string) {
    this.calls.push('show');
    return super.show(id);
  }
}

let ctx: Ctx;
let ids: Awaited<ReturnType<typeof seedDemo>>;
let milestone = '';
/** The desktop app's host, as far as the TUI sees it. */
const host = {
  live: new Set<string>(),
  typed: [] as string[],
  list: async () => [],
  liveFor: async (id: string) => (host.live.has(id) ? { id: 't1' } : undefined) as never,
  typeLine: async (id: string, line: string) => (host.live.has(id) ? host.typed.push(`${id}: ${line}`) && 1 : 0),
  host: async () => ({}) as never,
  close: () => {},
};
const driver = async (cols = 80, rows = 24) => {
  const d = new Driver(createSource(ctx, host), cols, rows);
  await d.load();
  return d;
};

before(async () => {
  if (skip) return;
  const ws = tmpDir('strand-tui-');
  ids = await seedDemo(ws);
  const cfg = join(ws, '.config');
  const env: NodeJS.ProcessEnv = { ...baseEnv(), STRAND_WORKSPACE: ws, XDG_CONFIG_HOME: cfg, APPDATA: cfg, HOME: cfg, USERPROFILE: cfg };
  delete env.STRAND_GITEA_URL;
  delete env.STRAND_GITEA_TOKEN;
  ctx = buildCtx(env, { out: () => {}, err: () => {} });
  milestone = (await ctx.beads.create({ title: 'First release', type: 'milestone', due: '2027-01-15' })).id;
});

test('the three views show what the cockpit model has, from one bd list', { skip }, async () => {
  const beads = new CountingBeads(ctx.config.trackerDir);
  const counted = { ...ctx, beads };
  const source = createSource(counted, host, new Model(counted));
  const d = new Driver(source);
  await d.load();
  assert.deepEqual(beads.calls, ['listAll'], 'one list, no call per bead');
  const model = new Model(ctx);

  assert.deepEqual(VIEWS, ['board', 'epics', 'milestones']);
  assert.equal(d.s.view, 'board', 'it starts on the Board');
  assert.match(d.screen, /^ 1 Board \(1 to approve\) {3}2 Epics {3}3 Milestones$/m);
  assert.match(d.screen, /^Build 1\/3 · Review 1\/3/m, 'the limits are on every view');

  await d.keys('x');
  const at = rowsOf(d.s).flatMap((r) => r.lines.map(lineText)).join('\n');
  for (const c of (await model.board()).cards) assert.ok(at.includes(`${c.id} `) && at.includes(c.title), c.id);
  for (const h of ['Backlog', 'Specify', 'Build', 'Verify', 'Review', 'Done']) assert.ok(at.includes(h), h);

  // A bead in review says where its pull request is.
  assert.match(at, /Document the export format[^]*demo\/orders-service#12 · CI unknown/);

  await d.keys('2');
  assert.match(d.screen, /Orders export v2/);
  assert.match(d.screen, /13% · 1\/8 closed/);
  await d.keys('3');
  assert.match(d.screen, /First release {2}(Due|Overdue)/);
  await d.keys('4', '5');
  assert.equal(d.s.view, 'milestones', 'there is no fourth view');
  await d.keys('tab');
  assert.equal(d.s.view, 'board', 'Tab goes round');
  await d.keys('?');
  assert.doesNotMatch(d.screen, /Brief|Review queue/);
  await d.keys('esc');
  assert.deepEqual(beads.calls, ['listAll'], 'changing view reads nothing');
});

test('a refresh shows what changed and keeps the selection and its place on screen', { skip }, async () => {
  const d = await driver(80, 12);
  // Down to the end and up again: the row is not at an edge, where scrolling it into view would hide a jump.
  await d.keys('end', 'up', 'up');
  const key = d.s.lists.board.key!;
  const line = () => d.screen.split('\n').findIndex((l) => l.startsWith('>'));
  const was = line();
  const b = await ctx.beads.create({ title: 'Arrived meanwhile', type: 'bug', priority: 0 });
  await d.keys('R');
  assert.equal(d.s.lists.board.key, key);
  assert.equal(line(), was);
  assert.ok(d.s.data!.board.cards.some((c) => c.id === b.id));
  // The selected bead goes: its neighbour is selected, never nothing.
  const data = d.s.data!;
  await d.event({ type: 'data', data: { ...data, board: { ...data.board, cards: data.board.cards.filter((c) => c.id !== key) } } });
  assert.ok(d.s.lists.board.key && d.s.lists.board.key !== key);
  assert.ok(line() > 0);
  await ctx.beads.close(b.id, 'test');
});

test('a failed refresh keeps the old data and says so', { skip }, async () => {
  const d = await driver();
  await d.event({ type: 'data-failed', problem: 'bd: no database' });
  assert.match(d.screen, /Not refreshed/);
  assert.match(d.screen, /bd: no database/);
  assert.match(d.screen, /Backlog \d/);
});

test('a bead opens to its story, criteria, spec and activity', { skip }, async () => {
  const d = await driver();
  await d.open(ids.specify);
  assert.match(d.screen, /As a buyer, I want to export the orders/);
  await d.keys('tab');
  assert.match(d.screen, /\[ \] Export downloads a CSV/);
  assert.match(d.screen, /Check: npm test -- export-current/);
  await d.keys('tab');
  assert.match(d.screen, /Scenario: export the current filter/);
  await d.keys('tab');
  assert.match(d.screen, /demo-session-1/);
  assert.match(d.screen, /Should the CSV use ; for EU locales\?/);
  await d.keys('esc');
  assert.equal(d.s.lists.board.key, ids.specify, 'back on the same row');
  await d.open(ids.verify);
  await d.keys('tab');
  assert.match(d.screen, /\[x\]/);
  assert.match(d.screen, /Evidence: /);
});

test('approving shows the criteria, asks, and only y approves; the running session is told', { skip }, async () => {
  const d = await driver();
  await d.open(ids.specify);
  await d.keys('a');
  assert.equal(d.s.bead!.tab, 'criteria');
  assert.equal(d.s.over, undefined, 'the criteria come first');
  await d.keys('a');
  assert.match(d.screen, /Approve the spec of/);
  await d.keys('enter', 'n');
  await d.keys('a', 'esc');
  const planned = async () => (await new Model(ctx).detail(ids.specify)).planApprovedAt;
  assert.equal(await planned(), undefined);

  // The spec moves while the question is on screen: refused, as in the cockpit.
  await d.keys('a');
  await ctx.beads.update(ids.specify, { design: 'Another spec' });
  await d.keys('y');
  assert.match(d.screen, /This bead changed since you opened it. Not approved/);
  assert.equal(await planned(), undefined);

  await d.keys('R');
  await d.reread(ids.specify);
  await d.keys('a');
  assert.equal(d.s.bead!.tab, 'spec', 'the changed part comes first');
  host.live.add(ids.specify);
  await d.keys('a', 'y');
  host.live.clear();
  assert.match(d.screen, /Spec approved. The running session was told./);
  assert.ok(await planned());
  assert.deepEqual(host.typed.splice(0), [`${ids.specify}: Spec approved. Start Build.`]);
  // The app reads the bead again after each write.
  await d.effect({ do: 'open', id: ids.specify });
  await d.keys('a');
  assert.match(d.screen, /approved already|Only a bead in Specify/);
});

test('a write that could not tell the session says both', { skip }, async () => {
  const sessionId = randomUUID();
  recordStart(ctx.config.trackerDir, { sessionId, beadId: ids.verify });
  markNeedsYou(ctx.config.trackerDir, sessionId, new Date(), true);
  host.live.add(ids.verify);
  const r = await createSource(ctx, host).run({ do: 'changes', id: ids.verify, note: 'Smaller' });
  host.live.clear();
  recordEnd(ctx.config.trackerDir, { sessionId });
  assert.ok('type' in r && r.type === 'done' && r.warn, JSON.stringify(r));
  assert.match(r.text, /^Change request sent\. .*shows a question, so it was not told/);
  assert.deepEqual(host.typed.splice(0), []);
});

test('request changes takes a text, refuses an empty one, and asks before it drops it', { skip }, async () => {
  const d = await driver();
  const b = await ctx.beads.create({ title: 'Needs a better spec', type: 'task', parent: ids.epic });
  await ctx.beads.setStatus(b.id, 'in_progress');
  await d.load();
  await d.open(b.id);
  await d.keys('c', 'ctrl-s');
  assert.ok(d.s.over?.kind === 'note' && d.s.over.error);
  await d.text('Split it\nin two');
  await d.keys('esc');
  assert.match(d.screen, /Discard what you typed/);
  await d.keys('n', 'ctrl-s');
  assert.match(d.screen, /Change request sent/);
  assert.match(JSON.stringify((await new Model(ctx).detail(b.id)).comments), /Split it\\nin two/);
  await ctx.beads.close(b.id, 'test');
});

test('new bead: the cockpit\'s fields and checks, then the bead opens', { skip }, async () => {
  const d = await driver();
  await d.keys('n', 'ctrl-s');
  assert.ok(d.s.over?.kind === 'form' && d.s.over.errors.title && d.s.over.errors.parent, 'both problems at once');
  await d.text('Typed in the TUI');
  await d.keys('tab', 'tab', 'tab', 'enter', 'c', 'h', 'o', 'enter');
  await d.keys('tab', 'tab', 'enter', 'down', 'enter');
  await d.keys('tab', 'enter', 'down', 'enter');
  await d.keys('tab', 'enter', 'enter', 'esc');
  assert.match(d.screen, /Type +chore/);
  assert.match(d.screen, /orders-service \(primary\)/);
  await d.keys('ctrl-s');
  assert.match(d.screen, /Created /);
  const made = await ctx.beads.show(d.s.bead!.id);
  assert.equal(made.title, 'Typed in the TUI');
  assert.equal(made.issue_type, 'chore');
  assert.ok(made.labels!.includes('repo:orders-service') && made.labels!.includes(`milestone:${milestone}`), String(made.labels));
  assert.equal((await new Model(ctx).detail(made.id)).parent, ids.epic);
  await ctx.beads.close(made.id, 'test');
});

test('start specifies from Backlog and works after it; resume offers the bead\'s sessions', { skip }, async () => {
  const d = await driver();
  await d.open(ids.bug);
  await d.keys('s');
  assert.deepEqual(d.started.pop(), ['work', ids.bug, '--specify']);
  await d.open(ids.verify);
  await d.keys('s');
  assert.deepEqual(d.started.pop(), ['work', ids.verify]);
  const sessionId = randomUUID();
  recordStart(ctx.config.trackerDir, { sessionId, beadId: ids.specify });
  recordEnd(ctx.config.trackerDir, { sessionId });
  await d.open(ids.specify);
  await d.keys('r');
  assert.match(d.screen, /Resume a session of/);
  await d.keys('enter');
  assert.deepEqual(d.started.pop(), ['work', ids.specify, '--resume', sessionId]);
  await d.open(ids.chore);
  await d.keys('s');
  assert.match(d.screen, /This bead is closed/);
});

test('a session that runs elsewhere: the desktop app\'s is refused, another terminal\'s is asked about', { skip }, async () => {
  const d = await driver();
  await d.open(ids.verify);
  host.live.add(ids.verify);
  await d.keys('s');
  host.live.clear();
  assert.match(d.screen, /runs in the cockpit/);
  assert.equal(d.started.length, 0);

  await d.open(ids.build);
  await d.keys('s');
  assert.match(d.screen, /has a live session already/);
  await d.keys('n');
  assert.equal(d.started.length, 0);
  await d.keys('s', 'y');
  assert.deepEqual(d.started, [['work', ids.build]]);
});

test('what the start checks refuse is said before the terminal is handed over', { skip }, async () => {
  const source = createSource(ctx, host);
  const start = (id: string, mode: 'work' | 'specify') => source.run({ do: 'start', id, start: { mode } });
  assert.match(JSON.stringify(await start(ids.verify, 'specify')), /is not in Backlog/);
  assert.match(JSON.stringify(await start(ids.blocked, 'specify')), /is on hold/);
  assert.match(JSON.stringify(await start('--help', 'work')), /No bead has this id\./);
  assert.match(JSON.stringify(await start(ids.epic, 'work')), /repo/);
});

/* ---------- keys, sizes ---------- */

test('an epic, by keys: made, edited, filled, closed with its open beads named, reopened, deleted when empty', { skip }, async () => {
  const d = await driver();
  const bead = await ctx.beads.create({ title: 'Goes in and out', type: 'task', parent: ids.epic });
  const row = async (id: string) => (await ctx.beads.listAll()).find((b) => b.id === id);
  await d.keys('1', 'N');
  assert.match(d.screen, /Press 2 for Epics or 3 for Milestones first/);
  await d.keys('2', 'N');
  assert.match(d.screen, /New epic/);
  assert.doesNotMatch(d.screen, /Repos|Type  |Due date/, 'only the fields of an epic');
  await d.text('Made in the TUI');
  await d.keys('tab');
  await d.text('Why it is there');
  await d.keys('ctrl-s');
  const id = d.s.bead!.id;
  assert.deepEqual([(await row(id))!.title, (await row(id))!.issue_type, (await row(id))!.description, (await row(id))!.parent], ['Made in the TUI', 'epic', 'Why it is there', undefined]);
  assert.match(d.screen, /e edit/, 'the open epic shows its keys');
  assert.doesNotMatch(d.screen, /description/i);

  await d.keys('e');
  assert.match(d.screen, new RegExp(`Edit epic ${id}`));
  await d.keys('end');
  await d.text(', twice');
  await d.keys('ctrl-s');
  assert.equal((await row(id))!.title, 'Made in the TUI, twice');
  assert.match(d.screen, /Saved .*title/);
  await d.keys('esc');

  await d.on('2', id);
  await d.keys('A', 'ctrl-s');
  assert.match(d.screen, /Tick a bead first/);
  await d.text(bead.id);
  await d.keys('enter');
  assert.match(d.screen, /Ctrl\+S add 1/);
  await d.keys('esc');
  assert.match(d.screen, /Leave without adding/);
  await d.keys('n', 'ctrl-s');
  assert.match(d.screen, new RegExp(`Added 1 bead to ${id}`));
  assert.equal((await row(bead.id))!.parent, id);

  await d.keys('D');
  assert.match(d.screen, /1 bead is under it/);
  await d.keys('C');
  assert.match(d.screen, /1 bead in it is still open\. Closing it does not close or change that bead\./);
  assert.match(d.screen, /Goes in and out/);
  await d.keys('n');
  assert.equal((await row(id))!.status, 'open');
  // Another bead arrives between the question and the answer: it asks again.
  await d.keys('C');
  const late = await ctx.beads.create({ title: 'Came late', type: 'task', parent: id });
  await d.keys('y');
  assert.match(d.screen.replace(/\s+/g, ' '), /This changed since you were asked\. 2 beads in it are still open/);
  assert.equal((await row(id))!.status, 'open');
  await d.keys('y');
  assert.match(d.screen, new RegExp(`Closed ${id}`));
  assert.deepEqual([(await row(id))!.status, (await row(bead.id))!.status], ['closed', 'open']);
  // It stays on screen and selected, with closed ones hidden, until the cursor moves.
  assert.equal(d.s.filter.hideClosed, true);
  assert.equal(d.s.lists.epics.key, id);
  await d.load();
  assert.ok(d.screen.includes(id));
  await d.keys('e');
  assert.match(d.screen, /is closed\. O reopens it/);
  await d.keys('C');
  assert.match(d.screen, /It is closed already/);
  await d.keys('O');
  assert.equal((await row(id))!.status, 'open');

  for (const b of [bead.id, late.id]) {
    await d.on('2', `${id}/${b}`);
    await d.keys('t');
    assert.equal((await row(b))!.parent, undefined);
  }
  await d.on('2', id);
  await d.keys('D');
  assert.match(d.screen, /This cannot be undone/);
  await d.keys('enter');
  assert.ok(await row(id), 'only y deletes');
  await d.keys('y');
  assert.equal(await row(id), undefined);
  assert.match(d.screen, new RegExp(`Deleted ${id}`));
  for (const b of [bead.id, late.id]) await ctx.beads.close(b, 'test');
});

test('an epic just closed leaves the screen when the cursor moves off it', { skip }, async () => {
  const d = await driver();
  const made: string[] = [];
  for (const title of ['Closes', 'Next to it']) made.push((await ctx.beads.create({ title, type: 'epic' })).id);
  await d.load();
  await d.keys('2');
  const [first, second] = d.s.data!.epics.map((e) => e.id).filter((x) => made.includes(x)) as [string, string];
  await d.on('2', first);
  await d.keys('C');
  assert.equal(d.s.lists.epics.key, first);
  await d.keys('down');
  assert.equal(d.s.lists.epics.key, second);
  assert.ok(!d.screen.includes(first));
  // The last row: there is no next one, so the cursor stays and so does the epic.
  await d.keys('C', 'down');
  assert.equal(d.s.lists.epics.key, second);
  await d.keys('up');
  assert.ok(!d.screen.includes(second));
});

test('Add beads drops the tick of a bead that is gone, so the rest can be added', { skip }, async () => {
  const d = await driver();
  const e = await ctx.beads.create({ title: 'Takes the rest', type: 'epic' });
  const [doomed, stays] = [await ctx.beads.create({ title: 'Doomed', type: 'task', parent: ids.epic }), await ctx.beads.create({ title: 'Stays', type: 'task', parent: ids.epic })];
  await d.load();
  await d.on('2', e.id);
  await d.keys('A');
  for (const b of [doomed, stays]) {
    await d.text(b.id);
    await d.keys('enter');
    for (const _ of b.id) await d.keys('backspace');
  }
  await ctx.beads.delete(doomed.id);
  await d.keys('ctrl-s');
  assert.ok(d.s.over?.kind === 'add');
  assert.match(d.screen, new RegExp(`${doomed.id} was not found`));
  assert.deepEqual(d.s.over.ticked, [stays.id]);
  await d.keys('ctrl-s');
  assert.match(d.screen, /Added 1 bead/);
  for (const b of [stays.id, e.id]) await ctx.beads.close(b, 'test');
});

test('a milestone, by keys: its due date, its beads, and a delete that takes only the milestone', { skip }, async () => {
  const d = await driver();
  await d.keys('3', 'N');
  assert.match(d.screen, /New milestone/);
  assert.doesNotMatch(d.screen, /Parent|Repos/);
  await d.text('Second release');
  await d.keys('tab', 'tab', 'tab');
  await d.text('next week');
  await d.keys('ctrl-s');
  assert.ok(d.s.over?.kind === 'form' && d.s.over.errors.due);
  for (let i = 0; i < 9; i++) await d.keys('backspace');
  await d.text('2028-02-29');
  await d.keys('ctrl-s');
  const id = d.s.bead!.id;
  const row = async (x: string) => (await ctx.beads.listAll()).find((b) => b.id === x);
  assert.equal((await row(id))!.due_at?.slice(0, 10), '2028-02-29');
  await d.keys('esc');
  await d.on('3', id);
  await d.keys('A');
  await d.text(ids.bug);
  await d.keys('enter', 'ctrl-s');
  assert.ok((await row(ids.bug))!.labels!.includes(`milestone:${id}`));
  await d.keys('D');
  assert.match(d.screen, /1 bead will be in no milestone\. It is not deleted\./);
  await d.keys('y');
  assert.equal(await row(id), undefined);
  assert.ok(await row(ids.bug));
  assert.ok(!(await row(ids.bug))!.labels!.some((l) => l.startsWith('milestone:')));
});

test('an epic just made is selected, also when a refresh that began before it lands after it', { skip }, async () => {
  const d = await driver();
  await d.keys('2');
  const old = await d.source.load();
  const e = await ctx.beads.create({ title: 'Just made', type: 'epic' });
  for (const ev of [{ type: 'done', text: 'Created', created: e.id }, { type: 'data', data: old }] as const) d.s = update(d.s, ev).state;
  assert.notEqual(d.s.lists.epics.key, e.id);
  await d.load();
  assert.equal(d.s.lists.epics.key, e.id);
  await d.keys('esc', 'home');
  await d.load();
  assert.notEqual(d.s.lists.epics.key, e.id, 'once: then the keys move it');
  await ctx.beads.close(e.id, 'test');
});

test('an epic changed elsewhere while its form is open is not overwritten', { skip }, async () => {
  const d = await driver();
  const e = await ctx.beads.create({ title: 'Two editors', type: 'epic' });
  await d.load();
  await d.on('2', e.id);
  await d.keys('e', 'end');
  await d.text('/here');
  await ctx.beads.update(e.id, { title: 'Two editors there', priority: 0 });
  await d.keys('ctrl-s');
  const said = d.screen.replace(/\s+/g, ' ');
  assert.match(said, /The title was changed on both sides, to: Two editors there\./);
  assert.equal((await ctx.beads.show(e.id)).title, 'Two editors there');
  await d.keys('ctrl-s');
  const now = await ctx.beads.show(e.id);
  assert.deepEqual([now.title, now.priority], ['Two editors/here', 0], 'what only they changed is kept');
  await ctx.beads.close(e.id, 'test');
});

test('AT-7 New bead has the Colour field while its type is epic', { skip }, async () => {
  const d = await driver();
  await d.keys('n');
  assert.doesNotMatch(d.screen, /Colour/);
  await d.text('Typed as an epic');
  const pick = async (field: RegExp, name: string) => {
    for (let i = 0; i < 20 && !field.test(d.screen); i++) await d.keys('tab');
    assert.match(d.screen, field);
    await d.keys('enter');
    await d.text(name);
    await d.keys('enter');
  };
  await pick(/> Type/, 'epic');
  assert.match(d.screen, /> Type +epic/, 'the type stays the field in hand');
  await pick(/> Colour/, 'pink');
  await d.keys('ctrl-s');
  const id = d.s.bead!.id;
  assert.deepEqual((await ctx.beads.show(id)).labels, ['colour:pink']);
  await ctx.beads.close(id, 'test');
});

test('AT-7 the colour of an epic, by keys: chosen when it is made, changed, and back to automatic', { skip }, async () => {
  const d = await driver();
  await d.keys('2', 'N');
  assert.match(d.screen, /Colour +Automatic/);
  await d.text('Has a colour');
  const pick = async (name: string) => {
    while (!/> Colour/.test(d.screen)) await d.keys('tab');
    await d.keys('enter');
    await d.text(name);
    await d.keys('enter');
  };
  await pick('teal');
  assert.match(d.screen, /Colour +Teal/);
  await d.keys('ctrl-s');
  const id = d.s.bead!.id;
  const labels = async () => (await ctx.beads.show(id)).labels ?? [];
  assert.deepEqual(await labels(), ['colour:teal']);
  await d.keys('e');
  assert.match(d.screen, /Colour +Teal/);
  await pick('blue');
  // Changed elsewhere meanwhile: named, not overwritten.
  await ctx.beads.update(id, { addLabels: ['colour:pink'], removeLabels: ['colour:teal'] });
  await d.keys('ctrl-s');
  assert.match(d.screen.replace(/\s+/g, ' '), /The colour was changed on both sides, to: Pink\./);
  assert.deepEqual(await labels(), ['colour:pink']);
  await d.keys('ctrl-s');
  assert.deepEqual(await labels(), ['colour:blue']);
  assert.match(d.screen, /Saved .*colour/);
  await d.keys('e');
  await pick('auto');
  await d.keys('ctrl-s');
  assert.deepEqual(await labels(), []);
  await d.keys('esc', '3', 'N');
  assert.doesNotMatch(d.screen, /Colour/, 'a milestone has none');
  await ctx.beads.close(id, 'test');
});

test('every command has a key of its own, and ? lists them all at 80x24', { skip }, async () => {
  for (const where of ['list', 'bead'] as const) {
    const used = BINDINGS.filter((b) => b.where === 'all' || b.where === where).flatMap((b) => b.keys);
    assert.equal(new Set(used).size, used.length, `no key twice in a ${where}`);
  }
  const d = await driver();
  await d.keys('?');
  let seen = d.screen;
  for (let i = 0; i < 5; i++) {
    await d.keys('pgdn');
    seen += d.screen;
  }
  for (const b of BINDINGS) assert.ok(seen.includes(b.show), b.command);
  await d.keys('up');
  assert.notEqual(d.screen, seen.slice(-d.screen.length), 'one step up moves at once');
  await d.keys('esc');
  assert.equal(d.s.over, undefined);
});

test('every screen fits its terminal, at any size, and the selection stays visible', { skip }, async () => {
  const d = await driver();
  const fits = (what: string) => {
    const lines = render(d.s).lines;
    assert.equal(lines.length, d.s.rows, `${what}: ${lines.length} lines`);
    for (const l of lines) assert.ok(width(toAnsi(l, d.s.cols, { color: false, unicode: true }).replace(/\x1b\[\d*m/g, '')) <= d.s.cols, what);
  };
  for (const [cols, rows] of [[80, 24], [120, 40], [40, 12], [200, 60], [20, 5], [80, 24]] as const) {
    await d.event({ type: 'resize', cols, rows });
    if (cols === 20) {
      assert.match(d.screen, /Strand needs 40x12/);
      fits('small');
      continue;
    }
    for (const v of VIEWS.keys()) {
      await d.keys(String(v + 1), 'end');
      fits(`${VIEWS[v]} at ${cols}x${rows}`);
      assert.ok(d.screen.split('\n').some((l) => l.startsWith('>')), `${VIEWS[v]} shows the selection`);
    }
    await d.open(ids.verify);
    for (const k of ['tab', 'tab', 'tab', '?', 'esc', 'c', 'esc', 'esc', 'n', 'end', 'tab', 'tab', 'tab', 'tab', 'tab', 'enter', 'esc', 'esc', 'esc']) {
      await d.keys(k);
      fits(`${k} at ${cols}x${rows}`);
    }
    d.s = { ...d.s, over: undefined, bead: undefined };
    for (const v of ['2', '3']) {
      await d.keys(v, 'home');
      for (const k of ['N', 'tab', 'tab', 'tab', 'tab', 'end', 'esc', 'e', 'tab', 'esc', 'A', 'enter', 'esc', 'y', 'C', 'pgdn', 'n', 'D', 'n']) {
        await d.keys(k);
        fits(`${k} in ${v} at ${cols}x${rows}`);
      }
      d.s = { ...d.s, over: undefined, bead: undefined };
    }
  }
});

test('folding, the filter and the closed toggle', { skip }, async () => {
  const d = await driver();
  await d.keys('2', ' ');
  assert.doesNotMatch(d.screen, /CSV header/);
  await d.keys(' ');
  assert.match(d.screen, /CSV header/);
  await d.keys('/', 'p', 'a', 'g', 'e', 'enter');
  assert.match(d.screen, /Page the orders API/);
  assert.doesNotMatch(d.screen, /CSV header/);
  await d.keys('esc');
  assert.doesNotMatch(d.screen, /Bump Node/);
  await d.keys('x');
  assert.match(d.screen, /Bump Node/);
});

test('a closed bead whose session still runs stays on the Board and Epics, with its light', { skip }, async () => {
  const sessionId = randomUUID();
  recordStart(ctx.config.trackerDir, { sessionId, beadId: ids.chore });
  const d = await driver(100, 50);
  assert.equal(d.s.filter.hideClosed, true);
  assert.match(d.screen, /^Done 1 of \d/m);
  assert.match(d.screen, /● .*Bump Node/);
  await d.keys('2');
  assert.match(d.screen, /● .*Bump Node/);
  const counts = /\d+\/\d+ closed/.exec(d.screen)?.[0];
  assert.ok(counts);
  recordEnd(ctx.config.trackerDir, { sessionId });
  await d.keys('R');
  assert.doesNotMatch(d.screen, /Bump Node/);
  assert.ok(d.screen.includes(counts), 'the counts are of the whole epic, shown or not');
});

test('a pull request line shortens the address, never the CI state or the number', { skip }, async () => {
  const d = await driver(100, 50);
  const line = (cols: number, pr: object) => {
    const cards = d.s.data!.board.cards.map((c) => (c.id === ids.review ? { ...c, pr: { owner: 'demo', repo: 'orders-service', number: 12, ...pr }, ciUnknown: true } : c));
    d.s = { ...d.s, cols, data: { ...d.s.data!, board: { ...d.s.data!.board, cards } } };
    const at = rowsOf(d.s).find((r) => r.key === ids.review)!.lines[1]!;
    assert.ok(width(lineText(at)) <= cols, lineText(at));
    return lineText(at).trim();
  };
  const url = 'https://github.com/demo/orders-service/pull/12';
  assert.equal(line(80, { url }), `${url} · CI unknown`);
  assert.equal(line(60, { url }), 'demo/orders-service#12 · CI unknown');
  assert.equal(line(40, { url, repo: 'a-service-with-a-long-name' }), 'demo/a-service-with…#12 · CI unknown');
});

test('AT-3 news of a pull request is in the row, the head and the Activity tab of its bead', { skip }, async () => {
  const d = await driver(100, 50);
  const news = { failed: true, reviews: 0, remarks: 1, text: 'CI failed on it.' };
  const cards = d.s.data!.board.cards.map((c) => (c.id === ids.review ? { ...c, news } : c));
  d.s = { ...d.s, data: { ...d.s.data!, board: { ...d.s.data!.board, cards } } };
  assert.match(lineText(rowsOf(d.s).find((r) => r.key === ids.review)!.lines[0]!), /CI failed · 1 new comment · /);
});

test('an escape sequence in a title is shown, not sent', { skip }, async () => {
  const b = await ctx.beads.create({ title: 'Evil \x1b]52;c;aGk=\x07 title \u202e', type: 'bug', parent: ids.epic });
  const d = await driver();
  await d.open(b.id);
  const sent = render(d.s).lines.map((l) => toAnsi(l, 80, { color: false, unicode: true })).join('');
  assert.doesNotMatch(sent.replace(/\x1b\[\d+m/g, ''), /[\x1b\x07\u202e]/);
  assert.match(sent, /Evil/);
  await ctx.beads.close(b.id, 'test');
});

/* ---------- what it is made of ---------- */

test('the TUI reaches only the UI\'s pure modules, no React and no server', () => {
  const seen = new Set<string>();
  const todo = readdirSync(join(root, 'src/tui')).map((f) => join(root, 'src/tui', f));
  const bad: string[] = [];
  while (todo.length > 0) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const m of readFileSync(file, 'utf8').matchAll(/^(?:import|export)(?! type)[^;]*?from '([^']+)'|import\('([^']+)'\)/gm)) {
      const spec = (m[1] ?? m[2])!;
      const from = `${relative(root, file)} imports ${spec}`;
      if (/^(react|fastify|electron)/.test(spec)) bad.push(from);
      if (!spec.startsWith('.')) continue;
      const target = resolve(dirname(file), spec);
      const rel = relative(root, target).replaceAll('\\', '/');
      if (rel.startsWith('ui/') && !rel.startsWith('ui/src/lib/')) bad.push(from);
      if (existsSync(target)) todo.push(target);
    }
  }
  assert.deepEqual(bad, []);
  assert.ok([...seen].some((f) => f.endsWith(join('ui', 'src', 'lib', 'views.ts'))), 'the walk reached the shared modules');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.ok(pkg.build.files.includes('ui/src/lib/**/*.ts'), 'the packaged app ships them');
});
