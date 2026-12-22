import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EDGES, dragSize, fit, keySize, limits, parseSize, type Edge } from '../ui/src/lib/size.ts';
import { readSize, writeSize } from '../ui/src/useSize.ts';

const all = Object.keys(EDGES) as Edge[];

test('default sizes: what the layout had before the edges could move', () => {
  assert.equal(fit('drawer', undefined, 750), 450); // 60%
  assert.equal(fit('drawer', undefined, 450), 250); // the page keeps 200
  assert.equal(fit('chat', undefined, 1224), 514); // 42%
  assert.equal(fit('chat', undefined, 849), 360);
  assert.equal(fit('chat', undefined, 2500), 760);
  assert.equal(fit('chatStacked', undefined, 750), 450);
  assert.equal(fit('edit', undefined, 1280), 640);
  assert.equal(fit('edit', undefined, 640), 480);
});

test('least and most: the pane and the page beside it both keep a usable size', () => {
  assert.deepEqual(limits('drawer', 750), { least: 200, most: 600 });
  assert.deepEqual(limits('drawer', 450), { least: 200, most: 300 });
  assert.deepEqual(limits('chat', 1224), { least: 280, most: 744 });
  assert.deepEqual(limits('chatStacked', 750), { least: 200, most: 560 });
  assert.deepEqual(limits('edit', 1280), { least: 360, most: 1232 });
});

test('a window too small for both: one size, never more than the room', () => {
  for (const e of all) {
    for (const room of [0, 100, 250, 330]) {
      const { least, most } = limits(e, room);
      assert.ok(least <= most && most <= Math.max(room, EDGES[e].least), `${e} ${room}`);
      assert.ok(fit(e, 900, room) <= Math.max(0, room), `${e} ${room}`);
    }
  }
  assert.deepEqual(limits('drawer', 340), { least: 200, most: 200 });
});

test('the chat has a range at every width beside the page, also with the sidebar pinned', () => {
  for (let window = 901; window <= 2000; window++) {
    for (const sidebar of [48, 256]) {
      const room = window - sidebar - 8;
      const { least, most } = limits('chat', room);
      assert.ok(most - least >= 60, `${window} ${sidebar}: ${least} to ${most}`);
      assert.ok(room - most >= 280, `${window} ${sidebar}: the page has ${room - most}`);
      assert.ok(fit('chat', undefined, room) >= 355, `${window} ${sidebar}`);
    }
  }
});

test('a window that shrinks and grows again gives the chosen size back', () => {
  const chosen = 560;
  assert.equal(fit('drawer', chosen, 750), 560);
  assert.equal(fit('drawer', chosen, 450), 300);
  assert.equal(fit('drawer', chosen, 750), 560);
  assert.equal(fit('drawer', 5, 750), 200);
});

test('parseSize: only a whole number of pixels, else the default', () => {
  assert.equal(parseSize('420'), 420);
  for (const bad of [null, '', '0', '-5', 'abc', 'NaN', 'Infinity', '1e3', '420px', '12.5', ' 420', '{"a":1}', 'null', '999999999']) assert.equal(parseSize(bad), undefined, String(bad));
});

test('keys: an arrow moves the edge its own way, Home is the least and End the most', () => {
  assert.equal(keySize('drawer', 'ArrowUp', 400, 750), 424);
  assert.equal(keySize('drawer', 'ArrowDown', 400, 750), 376);
  assert.equal(keySize('chat', 'ArrowLeft', 400, 1224), 424);
  assert.equal(keySize('edit', 'ArrowRight', 400, 1280), 376);
  assert.equal(keySize('drawer', 'Home', 400, 750), 200);
  assert.equal(keySize('drawer', 'End', 400, 750), 600);
  assert.equal(keySize('drawer', 'ArrowUp', 590, 750), 600);
  assert.equal(keySize('drawer', 'ArrowDown', 210, 750), 200);
  // Not this edge's keys.
  for (const k of ['ArrowLeft', 'ArrowRight', 'Escape', 'Tab', 'a']) assert.equal(keySize('drawer', k, 400, 750), undefined, k);
  assert.equal(keySize('chat', 'ArrowUp', 400, 1224), undefined);
});

test('drag: up or left makes the pane larger, within its limits', () => {
  assert.equal(dragSize('drawer', 400, -50, 750), 450);
  assert.equal(dragSize('chat', 400, 50, 1224), 350);
  assert.equal(dragSize('drawer', 400, -5000, 750), 600);
  assert.equal(dragSize('drawer', 400, 5000, 750), 200);
  assert.equal(dragSize('drawer', 400, -10.4, 750), 410);
});

function fakeStorage() {
  const data = new Map<string, string>();
  return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), removeItem: (k: string) => void data.delete(k), data };
}

test('storage: round trip per edge, and the default is no value', () => {
  const s = fakeStorage();
  writeSize('drawer', 420, s);
  writeSize('chat', 500, s);
  assert.deepEqual([...s.data], [['cockpit.drawer.height', '420'], ['cockpit.chat.width', '500']]);
  assert.equal(readSize('drawer', s), 420);
  // The chat takes the drawer's place in a narrow window, and its height.
  assert.equal(readSize('chatStacked', s), 420);
  writeSize('drawer', undefined, s);
  assert.equal(readSize('drawer', s), undefined);
  assert.equal(readSize('chat', s), 500);
  s.data.set('cockpit.edit.width', '-1');
  assert.equal(readSize('edit', s), undefined);
});

test('storage that throws gives the default, and a size then lasts until the window closes', () => {
  const no = () => {
    throw new Error('blocked');
  };
  const boom = { getItem: no, setItem: no, removeItem: no };
  assert.equal(readSize('drawer', boom), undefined);
  writeSize('drawer', 333, boom);
  assert.equal(readSize('drawer', boom), 333);
  writeSize('drawer', undefined, boom);
  assert.equal(readSize('drawer', boom), undefined);
});
