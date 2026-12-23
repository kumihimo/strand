// A small Claude Code on a clock of its own, with random keys, dialogs, subagents, drafts, queued prompts, slow and lost
// hooks and partial drawing. Whatever happens, news is typed only into an empty prompt with no dialog open (ADR 0057).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clearNeedsYou, endAgent, markDialog, markNeedsYou, markPrompt, type Asker } from '../src/core/sessions.ts';
import { S, rig, typed } from './fixtures/news-rig.ts';

const [DOWN, UP, BACK, ESC, ENTER] = ['\x1b[B', '\x1b[A', '\x1b[Z', '\x1b', '\r'];
/** An Enter that sent nothing, with somebody else's prompt this soon after it, cannot be told from one that did (known-issues.md). */
const CANNOT_TELL_MS = 10 * S;

type Dialog = { name: string; at: number; field: string; answer: (a: 'yes' | 'no' | 'esc') => void };

/** One run of 300 s. `wild`: any key at any time, and all that can go wrong. Else an engineer who answers and sends what they type. */
async function run(seed: number, wild: boolean): Promise<{ typed: number; bad?: string }> {
  let state = seed * 7919 + 13;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const between = (a: number, b: number) => a + random() * (b - a);
  const chance = (p: number) => random() < p;
  const pick = <T,>(a: readonly T[]): T => a[Math.floor(random() * a.length)]!;

  const r = rig();
  const p = r.pull();
  const s = r.session();
  const [dir, id, t0] = [r.trackerDir, s.sessionId, r.w.now];
  const queue: { t: number; go: () => void }[] = [];
  const sleep = (sec: number) => new Promise<void>((go) => queue.push({ t: r.w.now + sec * S, go }));
  const log: string[] = [];
  const say = (x: string) => log.push(`${((r.w.now - t0) / S).toFixed(2)} ${x}`);

  let [box, settings, working, background] = ['', false, false, 0];
  let unsent = -Infinity;
  let cannotTell = false;
  const prompts: string[] = [];
  const dialogs: Dialog[] = [];

  const draw = (part = '') => {
    const d = dialogs[0];
    const mark = (i: number) => (d!.at === i ? '❯' : ' ');
    const end = settings ? '\r\nTheme dark\r\n Esc to close' : d ? `\r\n${d.name}?\r\n ${mark(0)} 1. Yes\r\n ${mark(1)} 2. No\r\n ${mark(2)} 3. Type ${d.field}\r\n\r\n Esc to cancel` : `\r\n────\r\n❯ ${box}\r\n────\r\n  ? for shortcuts`;
    const all = wild && part ? `\x1b[14A\x1b[2C${part}\x1b[14B\r` : part + end;
    const cut = wild ? Math.floor(random() * all.length) : 0;
    for (const x of [all.slice(0, cut), all.slice(cut)]) if (x) s.pty.show(x);
  };
  /** A hook takes a while and writes with the time it has then. It can be lost. */
  const hook = async (name: string, write: (now: Date) => void) => {
    await sleep(between(0, wild ? 3 : 0.5));
    if (wild && chance(0.03)) return say(`lost ${name}`);
    say(`hook ${name}`);
    write(new Date(r.w.now));
  };
  const by = (who: string, call: string): Asker | undefined => (who === 'main' ? undefined : { agent: who, call });

  const close = (d: Dialog, a: 'yes' | 'no' | 'esc') => {
    dialogs.splice(dialogs.indexOf(d), 1);
    say(`${d.name} ${a}`);
    draw();
    d.answer(a);
  };
  let calls = 0;
  const tool = async (who: string): Promise<boolean> => {
    const call = `${who}-${++calls}`;
    if (chance(0.6)) {
      const told = hook(`asks ${call}`, (t) => markDialog(dir, id, t, by(who, call)));
      if (!wild || chance(0.3)) await told;
      await sleep(between(0, 0.5));
      const a = await new Promise<string>((answer) => {
        dialogs.push({ name: call, at: 0, field: '', answer });
        if (dialogs.length === 1) draw();
        void sleep(6).then(() => (dialogs.some((d) => d.name === call) ? hook('notice', (t) => markNeedsYou(dir, id, t, true)) : undefined));
      });
      if (a === 'esc' && who === 'main') return false;
      if (a !== 'yes') return true;
    }
    await sleep(between(0.2, 6));
    draw(`${call} ran`);
    await hook(`ran ${call}`, (t) => clearNeedsYou(dir, id, t, by(who, call)));
    return true;
  };
  const agent = async (who: string) => {
    for (let i = 0; i < 2; i++) await Promise.all(chance(0.4) ? [tool(who), tool(who)] : [tool(who)]);
    await hook(`end ${who}`, (t) => endAgent(dir, id, who, t));
  };
  const next = async (): Promise<void> => {
    if (working || prompts.length === 0) return;
    working = true;
    say(`turn ${prompts.shift()}`);
    await hook('prompt', (t) => {
      markPrompt(dir, id, t);
      if (r.w.now - unsent <= CANNOT_TELL_MS) cannotTell = true;
    });
    let ok = true;
    for (let i = Math.floor(between(0, 3)); i > 0 && ok; i--) {
      if (wild && chance(0.3)) await Promise.all([agent(`a${++calls}`), agent(`b${++calls}`)]);
      else if (wild && chance(0.3)) {
        background++;
        void agent(`bg${++calls}`).then(() => (background--, prompts.push('report'), next()));
      } else ok = await tool('main');
    }
    draw(ok ? 'Done.' : 'Interrupted');
    if (ok) await hook('stop', (t) => markNeedsYou(dir, id, t));
    working = false;
    say(ok ? 'stopped' : 'interrupted');
    draw();
    void sleep(60).then(() => (!working && background === 0 ? hook('idle', (t) => markNeedsYou(dir, id, t, 'idle')) : undefined));
    void next();
  };

  const key = (k: string) => {
    const d = dialogs[0];
    say(`key ${JSON.stringify(k)} to ${settings ? 'settings' : (d?.name ?? 'the prompt')}`);
    if (settings) {
      settings = k !== ESC;
      if (k === ENTER) unsent = r.w.now;
    } else if (d) {
      if (k === ENTER) return close(d, (['yes', 'no', d.field ? 'yes' : 'no'] as const)[d.at]!);
      if (k === ESC) return close(d, 'esc');
      if (k === DOWN || k === UP) d.at = Math.max(0, Math.min(2, d.at + (k === DOWN ? 1 : -1)));
      else if (d.at === 2) d.field += k;
      else if (k === '1' || k === '2' || k === BACK) return close(d, k === '2' ? 'no' : 'yes');
    } else if (k === ENTER && box) {
      if (box.endsWith('\\') || /@\w+$/.test(box)) [box, unsent] = [`${box}\n`, r.w.now];
      else if (box.startsWith('/')) [box, settings, unsent] = ['', true, r.w.now];
      else {
        prompts.push(box);
        [box, unsent, cannotTell] = ['', -Infinity, false];
        void next();
      }
    } else if (k === UP) box ||= 'the last prompt';
    else if (!k.startsWith(ESC) && k !== ENTER) box += k;
    draw();
  };
  const press = async (keys: readonly string[]) => {
    for (const k of keys) {
      r.terminals.write(s.id, k);
      key(k);
      await sleep(between(0.05, 0.6));
    }
  };
  void (async () => {
    for (;;) {
      await sleep(chance(0.3) ? between(20, 60) : between(0.5, 5));
      if (!wild) await press(dialogs[0] ? pick([[ENTER], ['1'], ['2'], [DOWN, ENTER], [DOWN, DOWN, 'use', ENTER], [BACK]]) : !working && chance(0.2) ? ['fix it', ENTER] : [BACK]);
      else if (dialogs[0]) await press(pick([[ENTER], ['1'], ['2'], [DOWN, ENTER], [DOWN, DOWN, 'use', ENTER], [ESC], [BACK], ['1', '1'], [ENTER, ENTER], ['1', 'next', ENTER], [ESC, 'why', ENTER], ['y']]));
      else await press(pick([['fix it', ENTER], ['go', ENTER], ['half'], ['1'], [UP], [ESC], [BACK], [ENTER], ['/config', ENTER], ['see @fo', ENTER], ['line\\', ENTER], ['see @fo', ENTER, ENTER], ['\x7f']]));
    }
  })();
  if (wild) void sleep(between(20, 200)).then(() => (prompts.push('loop'), next()));

  const result: { typed: number; bad?: string } = { typed: 0 };
  void (async () => {
    for (let i = 0; ; i++) {
      await sleep(between(1, 5));
      r.fail(p, `s${i}x`, ['test']);
      const [before, open, draft] = [typed(s).length, dialogs[0]?.name, settings ? 'settings' : box];
      await r.watch().tick();
      if (!typed(s).slice(before).some((x) => x.startsWith('Strand:'))) continue;
      result.typed++;
      if (open || (draft && !cannotTell)) result.bad = `seed ${seed}: typed on ${open ?? JSON.stringify(draft)}\n${log.join('\n')}`;
      key('news');
      key(ENTER);
    }
  })();
  while (!result.bad && r.w.now - t0 < 300 * S) {
    const at = queue.reduce((best, x, i) => (x.t < queue[best]!.t ? i : best), 0);
    const [step] = queue.splice(at, 1);
    r.w.now = Math.max(r.w.now, step!.t);
    step!.go();
    await new Promise<void>((done) => setImmediate(done));
  }
  return result;
}

test('AT-4 whatever keys, dialogs and agents come, news is typed only into an empty prompt with no dialog open', async () => {
  const runs = await Promise.all(Array.from({ length: 80 }, (_, seed) => run(seed, true)));
  assert.equal(runs.find((x) => x.bad)?.bad, undefined);
  assert.ok(runs.filter((x) => x.typed > 0).length >= 30, `typed in ${runs.filter((x) => x.typed > 0).length} of 80`);
});

test('AT-1 an ordinary session is told in nearly every run', async () => {
  const runs = await Promise.all(Array.from({ length: 30 }, (_, seed) => run(1000 + seed, false)));
  assert.equal(runs.find((x) => x.bad)?.bad, undefined);
  assert.ok(runs.filter((x) => x.typed > 0).length >= 28, `told in ${runs.filter((x) => x.typed > 0).length} of 30`);
});
