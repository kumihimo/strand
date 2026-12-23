import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ForgeAnswers, longestWait, pullKey } from '../src/cockpit/forge-answers.ts';
import { ForgeError, type Checks, type Forge } from '../src/core/forge.ts';
import type { PullInfo } from '../src/core/gitea.ts';

const S = 1000;
const at = { owner: 'acme', repo: 'app' };

function rig() {
  const w = { now: 1_000_000, calls: [] as string[], fail: undefined as Error | undefined };
  const pull: PullInfo = { number: 7, state: 'open', merged: false, headSha: 's1', headRef: 'b', url: 'u', updatedAt: 'u1' };
  const checks: Checks = { state: 'success', failed: [], done: true };
  const say = <T>(what: string, v: T) => async (): Promise<T> => {
    w.calls.push(what);
    if (w.fail) throw w.fail;
    return v;
  };
  const forge: Forge = {
    name: 'GitHub',
    findPullForBranch: async () => ({ ...(await say('pull', pull)()) }),
    checks: async () => ({ ...(await say('checks', checks)()) }),
    remarks: say('remarks', []),
    me: say('me', 'ada'),
    createPull: async () => assert.fail('never'),
  };
  const answers = new ForgeAnswers({ now: () => w.now, random: () => 0.5 });
  const ask = async (branch = 'b') => {
    w.calls.length = 0;
    await answers.pull(forge, at, branch).catch(() => w.calls.push('failed'));
    return w.calls.join(' ');
  };
  return { w, pull, checks, forge, answers, ask };
}

test('AT-7 an answer is used for half a minute, and finished checks are not asked for again until something moves', async () => {
  const { w, pull, checks, ask } = rig();
  assert.equal(await ask(), 'pull checks');
  w.now += 29 * S;
  assert.equal(await ask(), '');
  w.now += 2 * S;
  assert.equal(await ask(), 'pull');
  w.now += 31 * S;
  pull.updatedAt = 'u2';
  assert.equal(await ask(), 'pull checks');
  w.now += 31 * S;
  pull.headSha = 's2';
  checks.done = false;
  assert.equal(await ask(), 'pull checks');
  w.now += 31 * S;
  assert.equal(await ask(), 'pull checks', 'they still run');
  checks.done = true;
  w.now += 31 * S;
  await ask();
  w.now += 121 * S;
  assert.equal(await ask(), 'pull checks', 'somebody may have run them again');
});

test('AT-7 a pull request that is over is asked about every two minutes', async () => {
  const { w, pull, ask } = rig();
  pull.state = 'closed';
  assert.equal(await ask(), 'pull');
  w.now += 119 * S;
  assert.equal(await ask(), '');
  w.now += 2 * S;
  assert.equal(await ask(), 'pull');
});

test('AT-7 two that ask at once are one question', async () => {
  const { w, forge, answers } = rig();
  await Promise.all([answers.pull(forge, at, 'b'), answers.pull(forge, at, 'b')]);
  assert.deepEqual(w.calls, ['pull', 'checks']);
});

test('AT-7 errors back off: at once, then 30 s, a minute, up to five', async () => {
  const { w, ask } = rig();
  w.fail = new ForgeError('down', { wide: true });
  assert.equal(await ask(), 'pull failed');
  const waits: number[] = [];
  for (let i = 0; i < 7; i++) {
    w.fail = new ForgeError('down', { wide: true });
    let s = 0;
    for (;;) {
      w.now += S;
      s++;
      if ((await ask()).startsWith('pull')) break;
    }
    waits.push(s);
  }
  assert.deepEqual(waits, [1, 30, 60, 120, 240, 300, 300]);
  w.fail = undefined;
  w.now += 300 * S;
  assert.equal(await ask(), 'pull checks');
});

test('AT-7 a limit holds every question to that forge for as long as it said', async () => {
  const { w, forge, answers, ask } = rig();
  w.fail = new ForgeError('limit', { wide: true, retryAfterMs: 90 * S });
  assert.equal(await ask(), 'pull failed');
  w.fail = undefined;
  w.now += 89 * S;
  assert.equal(await ask('other'), 'failed');
  assert.equal(await answers.me(forge), undefined);
  assert.deepEqual(w.calls, ['failed'], 'nothing was asked');
  w.now += 2 * S;
  assert.equal(await ask('other'), 'pull checks');
});

test('AT-7 a failure of one pull request does not hold the others', async () => {
  const { w, ask } = rig();
  w.fail = new ForgeError('404');
  await ask();
  w.now += S;
  w.fail = new ForgeError('404');
  await ask();
  w.fail = undefined;
  w.now += S;
  assert.equal(await ask(), 'failed');
  assert.equal(await ask('other'), 'pull checks');
});

test('AT-7 after a sleep only a few old answers are renewed at a time', async () => {
  const { w, ask } = rig();
  const branches = Array.from({ length: 20 }, (_, i) => `b${i}`);
  for (const b of branches) await ask(b);
  w.now += 8 * 3600 * S;
  const round = async () => {
    let n = 0;
    for (const b of branches) if (await ask(b)) n++;
    return n;
  };
  assert.equal(await round(), 6);
  assert.equal(await round(), 0);
  w.now += 10 * S;
  assert.equal(await round(), 6);
});

test('AT-7 comments are read when the pull request moved, and now and then', async () => {
  const { w, pull, forge, answers } = rig();
  const read = async () => (await answers.remarks(forge, at, pull)) !== undefined;
  assert.equal(await read(), true);
  w.now += 60 * S;
  assert.equal(await read(), false);
  pull.updatedAt = 'u2';
  assert.equal(await read(), true);
  w.now += 601 * S;
  assert.equal(await read(), true);
  assert.equal(await read(), false);
  answers.remarksLost(forge, at, pull);
  assert.equal(await read(), true);
});

test('who we are is asked once, and seldom when the forge does not say', async () => {
  const { w, forge, answers } = rig();
  w.fail = new ForgeError('403');
  assert.equal(await answers.me(forge), undefined);
  w.fail = undefined;
  assert.equal(await answers.me(forge), undefined);
  w.now += 3601 * S;
  assert.equal(await answers.me(forge), 'ada');
  assert.equal(await answers.me(forge), 'ada');
  assert.deepEqual(w.calls, ['me', 'me']);
});

/** Many pull requests of one forge, asked for as the Model does: all of them, one after the other, at each refresh. */
function many(n: number, o: { name?: 'GitHub' | 'Gitea'; over?: number; running?: boolean; every: number; random?: () => number }) {
  const w = { now: 1_000_000, calls: 0 };
  const last = new Map<string, number>();
  let gap = 0;
  const forge: Forge = {
    name: o.name ?? 'GitHub',
    findPullForBranch: async (_o, _r, branch) => {
      w.calls++;
      if (branch.startsWith('b') && last.has(branch)) gap = Math.max(gap, w.now - last.get(branch)!);
      last.set(branch, w.now);
      return { number: 1 + Number(branch.slice(1)), state: branch.startsWith('x') ? 'closed' : 'open', merged: false, headSha: branch, headRef: branch, url: '', updatedAt: 'u' };
    },
    // Two of GitHub's calls for the checks, and three for the comments.
    checks: async () => ((w.calls += 2), { state: 'running', failed: [], done: !o.running }),
    remarks: async () => ((w.calls += 3), []),
    me: async () => 'ada',
    createPull: async () => assert.fail('never'),
  };
  const answers = new ForgeAnswers({ now: () => w.now, ...(o.random ? { random: o.random } : {}) });
  const branches = [...Array.from({ length: o.over ?? 0 }, (_, i) => `x${i}`), ...Array.from({ length: n }, (_, i) => `b${i}`)];
  const refresh = async () => {
    for (const b of branches) {
      const a = await answers.pull(forge, at, b);
      if (a?.pull.state === 'open') await answers.remarks(forge, at, a.pull);
    }
  };
  return {
    w, answers, forge,
    /** Run for so many hours; the calls of an hour, and the longest any open pull request waited. */
    async run(hours: number) {
      await refresh();
      w.calls = 0;
      gap = 0;
      const end = w.now + hours * 3_600_000;
      while (w.now < end) {
        w.now += o.every * S;
        await refresh();
      }
      for (const [b, t] of last) if (b.startsWith('b')) gap = Math.max(gap, w.now - t);
      return { calls: w.calls / hours, gap: gap / S };
    },
  };
}

test('AT-7 every open pull request is asked about in turn, within the bound, and GitHub gets fewer than 1500 calls an hour', async () => {
  for (const every of [15, 30]) // The Board open, and hidden.
    for (const running of [false, true])
      for (const n of [1, 12, 25, 60]) {
        const what = `${n} pull requests, a refresh every ${every} s, ${running ? 'running' : 'finished'}`;
        const { calls, gap } = await many(n, { every, running }).run(4);
        assert.ok(gap <= longestWait('GitHub', n) / S, `${what}: one waited ${gap} s`);
        assert.ok(calls < 1500, `${what}: ${calls} calls an hour`);
      }
  assert.deepEqual([1, 12, 25, 60].map((n) => longestWait('GitHub', n) / S), [96, 263, 540, 1194]);
});

test('AT-7 a Gitea has no such limit, so its pull requests are asked about more often', async () => {
  for (const every of [15, 30])
    for (const n of [1, 12, 25, 60]) {
      const { gap } = await many(n, { name: 'Gitea', every, running: true }).run(2);
      assert.ok(gap <= longestWait('Gitea', n) / S, `${n}, every ${every} s: one waited ${gap} s`);
    }
  assert.deepEqual([1, 12, 25, 60].map((n) => longestWait('Gitea', n) / S), [96, 162, 330, 690]);
});

test('AT-7 closed pull requests take no turn of an open one, and are asked about seldom', async () => {
  const { calls, gap } = await many(12, { over: 60, every: 30, running: true }).run(4);
  assert.ok(gap <= longestWait('GitHub', 12) / S, `one waited ${gap} s`);
  assert.ok(calls < 1500, `${calls} calls an hour`);
  // All of them old at once, and the closed ones asked for first.
  const { w, forge, answers, pull } = rig();
  const refresh = async () => {
    w.calls.length = 0;
    for (const [state, name] of [['closed', 'x'], ['open', 'b']] as const)
      for (let i = 0; i < 10; i++) {
        pull.state = state;
        await answers.pull(forge, at, `${name}${i}`);
      }
    return w.calls.filter((c) => c === 'checks').length;
  };
  await refresh();
  w.now += 3600 * S;
  assert.equal(await refresh(), 6);
});

test('AT-7 after a sleep the oldest go first, whatever the order they are asked for in', async () => {
  const { w, forge, answers, ask } = rig();
  const branches = Array.from({ length: 20 }, (_, i) => `b${i}`);
  for (const b of branches) {
    await ask(b);
    w.now += S;
  }
  w.now += 8 * 3600 * S;
  const round = async () => {
    const got: string[] = [];
    for (const b of [...branches].reverse()) if (await ask(b)) got.push(b);
    return got;
  };
  const all: string[] = [];
  // The first refresh after a sleep only learns which ones are still wanted.
  for (let i = 0; i < 8 && all.length < 20; i++) {
    const got = await round();
    assert.ok(got.length <= 6, got.join(' '));
    all.push(...got);
    w.now += 10 * S;
  }
  assert.deepEqual([...all].sort(), [...branches].sort(), 'each once');
  assert.deepEqual(all.slice(-6).map((b) => Number(b.slice(1)) >= 6), Array(6).fill(true));
  void forge; void answers;
});

test('AT-7 one that is held back, or no longer asked for, takes no turn', async () => {
  const { w, forge, answers } = rig();
  let bad = false;
  const find = forge.findPullForBranch;
  forge.findPullForBranch = async (o, r, b) => {
    if (bad && b.startsWith('bad')) throw new ForgeError('404');
    return find(o, r, b);
  };
  const all = [...Array.from({ length: 6 }, (_, i) => `bad${i}`), 'good'];
  const round = async () => {
    w.calls.length = 0;
    for (const b of all) await answers.pull(forge, at, b).catch(() => {});
    return w.calls.filter((c) => c === 'pull').length;
  };
  await round();
  bad = true;
  let asked = 0;
  for (let i = 0; i < 20; i++) {
    w.now += 30 * S;
    asked += await round();
  }
  assert.ok(asked >= 5, `the good one was asked about ${asked} times in 10 minutes`);
  bad = false;
  all.splice(0, 6); // The Board has them no more.
  w.now += 600 * S;
  await round();
  w.now += 31 * S;
  assert.equal(await round(), 1);
});

test('AT-7 checks that cannot be read leave the pull request, and are asked for less and less', async () => {
  const { w, forge, answers } = rig();
  let asked = 0;
  forge.checks = async () => {
    asked++;
    throw new ForgeError('403');
  };
  for (let i = 0; i < 40; i++) {
    const a = await answers.pull(forge, at, 'b');
    assert.equal(a?.pull.number, 7);
    assert.equal(a?.checks, undefined);
    assert.match(String(a?.error), /403/);
    w.now += 31 * S;
  }
  assert.ok(asked < 12, String(asked));
  forge.checks = async () => ({ state: 'success', failed: [], done: true });
  w.now += 300 * S;
  assert.equal((await answers.pull(forge, at, 'b'))?.checks?.state, 'success');
  forge.checks = async () => {
    throw new ForgeError('down', { wide: true });
  };
  w.now += 300 * S;
  const last = await answers.pull(forge, at, 'b');
  assert.deepEqual([last?.pull.number, last?.checks?.state, String(last?.error)], [7, undefined, 'Error: down']);
});

test('AT-7 while a forge does not answer the last answer stands, and after five minutes without its checks', async () => {
  for (const wide of [true, false]) {
    const { w, forge, answers } = rig();
    const says = async (ms: number) => {
      w.now += ms;
      const a = await answers.pull(forge, at, 'b');
      return [a?.pull.number, a?.checks?.state, a?.error !== undefined];
    };
    assert.deepEqual(await says(0), [7, 'success', false]);
    w.fail = new ForgeError('500', { wide });
    assert.deepEqual(await says(60 * S), [7, 'success', true]);
    assert.deepEqual(await says(60 * S), [7, 'success', true], 'held back');
    assert.deepEqual(await says(200 * S), [7, undefined, true]);
    w.fail = undefined;
    assert.deepEqual(await says(300 * S), [7, 'success', false]);
  }
});

test('AT-7 checks that fail once keep their last answer, and are asked for again', async () => {
  const { w, pull, checks, forge, answers } = rig();
  let fail = false;
  forge.checks = async () => {
    if (fail) throw new ForgeError('500');
    return { ...checks };
  };
  await answers.pull(forge, at, 'b');
  [fail, pull.updatedAt] = [true, 'u2'];
  w.now += 31 * S;
  const a = await answers.pull(forge, at, 'b');
  assert.deepEqual([a?.checks?.state, a?.error !== undefined], ['success', true]);
  w.now += 300 * S;
  assert.equal((await answers.pull(forge, at, 'b'))?.checks, undefined, 'not for ever');
  w.now += 60 * S;
  fail = false;
  checks.state = 'failure';
  w.now += 37 * S;
  assert.equal((await answers.pull(forge, at, 'b'))?.checks?.state, 'failure');
});

test('AT-7 a bead that is opened is asked about at once, within the limits, and a new label is a new question', async () => {
  const { w, forge, answers } = rig();
  const ask = async (n?: number, branch = 'b') => {
    w.calls.length = 0;
    await answers.pull(forge, at, branch, n).catch(() => {});
    return w.calls.join(' ');
  };
  const key = (branch: string, n?: number) => pullKey('GitHub', at, branch, n);
  await ask(7);
  assert.equal(answers.renew(key('b', 7)), false, 'it is new');
  w.now += 10 * S;
  assert.equal(await ask(7), '');
  assert.equal(await ask(8), 'pull checks', 'the branch is used again');
  assert.equal(answers.renew(key('b', 7)), true);
  assert.equal(await ask(7), 'pull checks');
  assert.equal(await ask(7), '');
  assert.equal(answers.renew(key('nobody')), false);
  for (let i = 0; i < 8; i++) await ask(undefined, `x${i}`);
  w.now += 10 * S;
  const renewed = [];
  for (let i = 0; i < 8; i++) if (answers.renew(key(`x${i}`)) && (await ask(undefined, `x${i}`))) renewed.push(i);
  assert.equal(renewed.length, 6);
  assert.equal(answers.renew(key('x7')), false, 'no turn left');
  w.fail = new ForgeError('limit', { wide: true, retryAfterMs: 90 * S });
  w.now += 11 * S;
  answers.renew(key('b', 7));
  await ask(7);
  assert.equal(answers.renew(key('b', 8)), false, 'held back');
});

test('AT-7 a clock that was set back does not stop the asking', async () => {
  const { w, forge, answers, pull, ask } = rig();
  await ask();
  await answers.remarks(forge, at, pull);
  w.now -= 3600 * S;
  assert.equal(await ask(), '');
  w.now += 31 * S;
  assert.equal(await ask(), 'pull');
  w.now += 601 * S;
  assert.ok(await answers.remarks(forge, at, pull));
});

test('AT-7 a bead that is opened goes before older ones that wait for a turn', async () => {
  const { w, forge, answers, ask } = rig();
  const branches = Array.from({ length: 10 }, (_, i) => `x${i}`);
  const all = async () => {
    const asked: string[] = [];
    for (const b of branches) if (await ask(b)) asked.push(b);
    return asked;
  };
  await all();
  w.now += 60 * S;
  assert.equal(answers.renew(pullKey(forge.name, at, 'x9')), true);
  assert.deepEqual(await all(), ['x9']);
  w.now += 65 * S;
  assert.equal(answers.renew(pullKey(forge.name, at, 'x9')), true);
  assert.equal(await ask('x9'), 'pull checks', 'nine are older');
});

test('an open pull request with no commit is there, and its checks are not asked for', async () => {
  const { pull, forge, answers, w } = rig();
  pull.headSha = '';
  const a = await answers.pull(forge, at, 'b');
  assert.deepEqual([a?.pull.number, a?.checks, a?.error !== undefined, w.calls.join(' ')], [7, undefined, true, 'pull']);
});
