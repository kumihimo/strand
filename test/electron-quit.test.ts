// The order and the limits of a quit (electron/quit.ts), with a stand-in window, server and clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EXIT_MS, PAGE_MS, SERVER_MS, SETTLE_MS, quitOf } from '../electron/quit.ts';

type Page = 'closes' | 'asks' | 'hangs';

function app(page: Page, o: { server?: 'closes' | 'fails' | 'hangs' | 'none'; stays?: boolean } = {}) {
  const log: string[] = [];
  const timers: { at: number; fn: () => void }[] = [];
  let now = 0;
  let open = true;
  let gone = false;
  const closed = () => {
    if (!open) return;
    open = false;
    log.push('window');
    q.closed();
    // Electron tells it after `closed`; on macOS the app stays.
    if (!o.stays && !gone) quit();
  };
  const win = {
    page,
    close() {
      if (!q.closing()) return;
      if (win.page === 'closes') closed();
    },
    destroy: closed,
  };
  const quit = () => {
    if (gone || !q.goesOn()) return;
    if (open && server !== 'none') throw new Error('quit went on with its window open');
    gone = true;
    log.push('quit');
  };
  const server = o.server ?? 'closes';
  const closeServer = () => {
    log.push('server');
    return server === 'closes' ? Promise.resolve() : server === 'fails' ? Promise.reject(new Error('no')) : new Promise<void>(() => {});
  };
  const q = quitOf({
    relaunch: () => void log.push('relaunch'),
    win: () => (open ? win : undefined),
    closeServer: () => (server === 'none' ? undefined : closeServer),
    quit,
    exit: () => void (gone || log.push('exit')),
    after: (ms, fn) => {
      const t = { at: now + ms, fn };
      timers.push(t);
      return () => void (timers.includes(t) && timers.splice(timers.indexOf(t), 1));
    },
    log: () => {},
  });
  const pass = async (ms: number) => {
    now += ms;
    for (const t of timers.filter((x) => x.at <= now)) {
      timers.splice(timers.indexOf(t), 1);
      t.fn();
    }
    await new Promise((r) => setImmediate(r));
  };
  return { log, quit, win, q, closed, pass };
}

test('a quit closes the window, then the server, then the app, each once', async () => {
  const a = app('closes');
  a.quit();
  await a.pass(0);
  assert.deepEqual(a.log, ['window', 'server', 'quit']);
  await a.pass(EXIT_MS);
  assert.deepEqual(a.log, ['window', 'server', 'quit']);
});

test('before the server listens a quit goes on at once', () => {
  const a = app('closes', { server: 'none' });
  a.quit();
  assert.deepEqual(a.log, ['quit']);
});

test('a page that hangs is closed after the limit, also after a Yes, and not before', async () => {
  for (const yes of [false, true]) {
    const a = app('hangs');
    a.quit();
    await a.pass(PAGE_MS - 1);
    if (yes) {
      a.q.asking();
      await a.pass(PAGE_MS * 10); // The question is open.
      assert.deepEqual(a.log, []);
      a.q.answered({ yes: true, closing: true });
      await a.pass(PAGE_MS - 1);
    }
    assert.deepEqual(a.log, []);
    await a.pass(1);
    assert.deepEqual(a.log, ['window', 'server', 'quit']);
  }
});

test('a refused quit leaves the window and the server; the next quit, and the X, work', async () => {
  const a = app('asks');
  a.quit();
  a.q.answered({ yes: false, closing: true });
  await a.pass(PAGE_MS * 3);
  assert.deepEqual(a.log, []);
  assert.equal(a.q.ending(), false);
  a.win.page = 'closes';
  a.quit();
  await a.pass(0);
  assert.deepEqual(a.log, ['window', 'server', 'quit']);
});

test('closing the window alone does not quit on macOS, not even after a refused quit', async () => {
  const a = app('asks', { stays: true });
  a.quit();
  a.q.answered({ yes: false, closing: true });
  await a.pass(SETTLE_MS);
  a.win.page = 'closes';
  a.win.close();
  await a.pass(PAGE_MS);
  assert.deepEqual(a.log, ['window']);
  a.quit();
  await a.pass(0);
  assert.deepEqual(a.log, ['window', 'server', 'quit']);
});

test('a second quit while the first waits adds nothing', async () => {
  const a = app('hangs', { server: 'hangs' });
  a.quit();
  a.quit();
  await a.pass(PAGE_MS);
  a.quit();
  a.quit();
  await a.pass(SERVER_MS);
  assert.deepEqual(a.log, ['window', 'server', 'quit']);
});

test('a second launch while the server closes starts the app again, once; before that it does not', async () => {
  const a = app('asks', { server: 'hangs' });
  assert.equal(a.q.launchedAgain(), false);
  a.quit();
  assert.equal(a.q.launchedAgain(), false);
  a.closed();
  assert.equal(a.q.launchedAgain(), true);
  assert.equal(a.q.launchedAgain(), true);
  assert.deepEqual(a.log, ['window', 'server', 'relaunch']);
  await a.pass(SERVER_MS);
  assert.deepEqual(a.log, ['window', 'server', 'relaunch', 'quit']);
});

test('while the page asks, another quit or close does nothing', async () => {
  const a = app('asks');
  a.quit();
  a.q.asking();
  a.win.page = 'closes';
  a.quit();
  assert.equal(a.q.closing(), false);
  assert.deepEqual(a.log, []);
  a.q.answered({ yes: false, closing: true });
  // One that waited behind the question comes right after it.
  a.quit();
  assert.equal(a.q.closing(), false);
  await a.pass(SETTLE_MS - 1);
  assert.deepEqual(a.log, []);
  await a.pass(1);
  a.quit();
  assert.deepEqual(a.log, ['window', 'server']);
});

test('a Yes to a reload does not start the limit of a close', async () => {
  const a = app('asks');
  a.q.asking();
  a.q.answered({ yes: true, closing: false });
  await a.pass(PAGE_MS * 2);
  assert.deepEqual(a.log, []);
});

test('a server that fails or does not close holds the app no longer than its limit', async () => {
  const fails = app('closes', { server: 'fails' });
  fails.quit();
  await fails.pass(0);
  assert.deepEqual(fails.log, ['window', 'server', 'quit']);
  const hangs = app('closes', { server: 'hangs' });
  hangs.quit();
  assert.equal(hangs.q.ending(), true);
  await hangs.pass(SERVER_MS - 1);
  assert.deepEqual(hangs.log, ['window', 'server']);
  await hangs.pass(1);
  assert.deepEqual(hangs.log, ['window', 'server', 'quit']);
});

test('AT-2 only a close by the user stays in the tray: never one of a quit, during a question or without a server', async () => {
  const a = app('asks');
  assert.equal(a.q.stays(() => true), true);
  assert.equal(a.q.stays(() => false), false);
  a.quit();
  assert.equal(a.q.stays(() => assert.fail('not asked in a quit')), false);
  a.q.asking();
  a.q.answered({ yes: false, closing: true });
  assert.equal(a.q.stays(() => true), false, 'just after a No');
  await a.pass(SETTLE_MS);
  assert.equal(a.q.stays(() => true), true, 'the quit was called off');
  assert.equal(app('closes', { server: 'none' }).q.stays(() => true), false);
  const b = app('closes', { stays: true });
  b.quit();
  await b.pass(0);
  assert.equal(b.q.stays(() => true), false, 'the server is closed');
});
