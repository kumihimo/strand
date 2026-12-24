// When something is told on the desktop, and that it is told once (ADR 0059).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import type { NewsMode } from '../src/core/config.ts';
import type { ListedBead } from '../src/core/bd.ts';
import { endTerminalSession, writeEntry } from '../src/core/sessions.ts';
import { claim, specHash, writeSentBack } from '../src/core/notice-store.ts';
import type { Notice } from '../src/core/notices.ts';
import { NoticeWatch, type NoticeSnapshot } from '../src/cockpit/notice-watch.ts';
import { tmpDir } from './fixtures/tmp.ts';

type Card = NoticeSnapshot['cards'][number];

function rig() {
  const trackerDir = tmpDir('strand-notice-');
  const w = {
    cards: [] as Card[],
    beads: new Map<string, ListedBead>(),
    pulls: [] as NoticeSnapshot['pulls'],
    asked: new Set<string>(),
    seen: undefined as string | undefined,
    shown: [] as Notice[],
    warned: [] as string[],
    looks: 0,
    broken: undefined as Error | undefined,
  };
  const config = { trackerDir, notifyApproval: 'on' as NewsMode, notifyFailed: 'on' as NewsMode, notifyReview: 'on' as NewsMode };
  const make = (show = (n: Notice) => void w.shown.push(n), over: Partial<NoticeSnapshot> = {}) =>
    new NoticeWatch({
      config,
      snapshot: async () => {
        w.looks++;
        if (w.broken) throw w.broken;
        return { cards: w.cards, pulls: w.pulls, asked: w.asked, beads: w.beads, ...over };
      },
      inView: async () => w.seen,
      show,
      warn: (l) => w.warned.push(l),
      platform: 'linux',
    });
  const card = (id: string, o: Partial<Card> = {}): Card => {
    const c = { id, title: `Title ${id}`, type: 'feature', status: 'in_progress', stage: 'build' as const, held: false, awaitingApproval: false, ciUnknown: false, ...o };
    w.cards = [...w.cards.filter((x) => x.id !== id), c];
    if (!w.beads.has(id)) w.beads.set(id, { id } as ListedBead);
    return c;
  };
  const waits = (id: string, description = 'A story') => {
    w.beads.set(id, { id, description } as ListedBead);
    return card(id, { stage: 'specify', awaitingApproval: true });
  };
  /** What a forge says of the bead's pull request; without a state it does not answer. */
  const forge = (id: string, state?: 'success' | 'failure' | 'pending', sha = 's1') => {
    w.asked.add(id);
    w.pulls = [...w.pulls.filter((p) => p.id !== id), ...(state ? [{ id, pull: { headSha: sha }, checks: { state } } as NoticeSnapshot['pulls'][number]] : [])];
    return card(id, { stage: state === undefined || state === 'success' ? 'review' : 'verify', pr: { number: 7 }, ciUnknown: state === undefined });
  };
  const fails = (id: string, sessionId = 's1', startedAt = '2026-01-01T00:00:00.000Z') => {
    writeEntry(trackerDir, { sessionId, beadId: id, startedAt });
    endTerminalSession(trackerDir, { beadId: id, sessionId, startedAt, failed: true });
  };
  const told = () => w.shown.splice(0).map((n) => `${n.title}|${n.body}`);
  const files = () => (existsSync(join(trackerDir, '.strand', 'notified')) ? readdirSync(join(trackerDir, '.strand', 'notified')) : []);
  return { trackerDir, w, config, make, card, waits, forge, fails, told, files };
}

/** One whose first look is over. */
async function settled() {
  const r = rig();
  const watch = r.make();
  await watch.tick();
  return { ...r, watch };
}

test('AT-4 the first look at a tracker tells nothing of what is there, and the next one what is new', async () => {
  const r = rig();
  r.waits('sub-a1');
  const watch = r.make();
  await watch.tick();
  assert.deepEqual(r.told(), []);
  r.waits('sub-b2');
  await watch.tick();
  assert.deepEqual(r.told(), ['Waits for your approval|sub-b2 Title sub-b2']);
});

test('AT-4 each event is told once, not again by a later look, another Strand or one after a restart', async () => {
  const r = await settled();
  r.waits('sub-a1');
  const other = r.make();
  await Promise.all([r.watch.tick(), other.tick()]);
  await r.watch.tick();
  await r.make().tick();
  assert.equal(r.told().length, 1);
});

test('AT-4 what happened while the app was closed is told at its start, as one', async () => {
  const r = await settled();
  r.watch.stop();
  r.waits('sub-a1');
  r.waits('sub-b2');
  await r.watch.tick();
  assert.deepEqual(r.told(), [], 'stopped');
  await r.make().tick();
  assert.deepEqual(r.told(), ['2 beads need you|Waits for your approval: sub-a1 Title sub-a1\nWaits for your approval: sub-b2 Title sub-b2']);
});

test('AT-4 a spec that is sent back is told again once it changed, each time it is sent back', async () => {
  const r = await settled();
  const back = (description: string) => writeSentBack(r.trackerDir, 'sub-a1', specHash({ description }));
  const look = async (description: string) => {
    r.waits('sub-a1', description);
    await r.watch.tick();
    return r.told().length;
  };
  assert.equal(await look('one'), 1);
  back('one');
  assert.equal(await look('one'), 0);
  assert.deepEqual([await look('two'), await look('three')], [1, 0]);
  back('three');
  assert.equal(await look('one'), 1);
  back('one');
  assert.equal(await look('four'), 1, 'one was sent back twice');
});

test('AT-4 a spec that fails the rules for a moment while it is written again is not told twice', async () => {
  const r = await settled();
  r.waits('sub-a1');
  await r.watch.tick();
  assert.equal(r.told().length, 1);
  r.card('sub-a1', { stage: 'specify' });
  await r.watch.tick();
  r.waits('sub-a1', 'more');
  await r.watch.tick();
  assert.deepEqual(r.told(), []);
});

test('AT-4 a bead that is closed and opened again does not tell its old failures', async () => {
  const r = await settled();
  r.card('sub-a1');
  r.fails('sub-a1');
  await r.watch.tick();
  assert.equal(r.told().length, 1);
  r.card('sub-a1', { status: 'closed', stage: 'done' });
  r.card('sub-b2', { status: 'closed', stage: 'done' });
  r.fails('sub-b2', 's2');
  await r.watch.tick();
  r.card('sub-a1');
  r.card('sub-b2');
  await r.watch.tick();
  assert.deepEqual(r.told(), [], 'nor one that came while it was closed');
});

test('AT-4 an app with an older snapshot does not make another one tell again', async () => {
  const r = await settled();
  const other = r.make(undefined, { cards: [], beads: new Map([['sub-z9', { id: 'sub-z9' } as ListedBead]]) });
  r.waits('sub-a1');
  await r.watch.tick();
  await other.tick();
  await r.watch.tick();
  assert.equal(r.told().length, 1);
});

test('AT-4 what a forge that does not answer at the first look says later is no news, but what comes after that is', async () => {
  const r = rig();
  for (const id of ['sub-a1', 'sub-b2', 'sub-c3']) r.forge(id);
  const watch = r.make();
  await watch.tick();
  await watch.tick();
  r.forge('sub-a1', 'success');
  r.forge('sub-b2', 'failure');
  r.forge('sub-c3', 'pending');
  await watch.tick();
  assert.deepEqual(r.told(), []);
  r.forge('sub-a1', 'failure');
  r.forge('sub-b2', 'failure', 's2');
  r.forge('sub-c3', 'success');
  await watch.tick();
  assert.match(r.told().join(), /^3 beads need you.*CI failed: sub-a1.*CI failed: sub-b2.*Ready for review: sub-c3/s);
});

test('AT-4 a bead told as ready while nobody is logged in to the forge is not told again after the login', async () => {
  const r = await settled();
  const pr = { stage: 'review' as const, pr: { number: 7 }, ciUnknown: true };
  r.card('sub-a1', pr);
  await r.watch.tick();
  assert.deepEqual(r.told(), ['Ready for review|sub-a1 Title sub-a1']);
  r.forge('sub-a1', 'success');
  await r.watch.tick();
  assert.deepEqual(r.told(), []);
  r.card('sub-b2', pr);
  await r.watch.tick();
  r.told();
  r.card('sub-b2', { ...pr, pr: { number: 8 } });
  await r.watch.tick();
  assert.equal(r.told().length, 1, 'another pull request');
  const first = rig();
  first.card('sub-a1', { ...pr, stage: 'build' });
  const watch = first.make();
  await watch.tick();
  first.card('sub-a1', pr);
  await watch.tick();
  assert.equal(first.told().length, 1, 'ready after the first look, still without a forge');
});

test('AT-4 at the first look a forge may give a pull request without its checks, or not say that a bead is not verified yet', async () => {
  const r = rig();
  r.forge('sub-a1');
  r.w.pulls = [{ id: 'sub-a1', pull: { headSha: 's1' } }];
  r.forge('sub-b2');
  r.card('sub-b2', { stage: 'build', pr: { number: 7 }, ciUnknown: true });
  const watch = r.make();
  await watch.tick();
  r.forge('sub-a1', 'failure');
  r.forge('sub-b2', 'success');
  await watch.tick();
  assert.deepEqual(r.told(), ['Ready for review|sub-b2 Title sub-b2']);
});

test('AT-5 a kind that is turned on while the forge is away tells nothing old either', async () => {
  const r = await settled();
  r.config.notifyFailed = 'off';
  r.forge('sub-a1');
  await r.watch.tick();
  r.config.notifyFailed = 'on';
  await r.watch.tick();
  r.forge('sub-a1', 'failure');
  await r.watch.tick();
  assert.deepEqual(r.told(), []);
});

test('AT-4 one empty list from Beads forgets nothing', async () => {
  const r = await settled();
  r.waits('sub-a1');
  await r.watch.tick();
  r.told();
  for (const f of r.files()) utimesSync(join(r.trackerDir, '.strand', 'notified', f), 0, 0);
  const { cards, beads } = r.w;
  Object.assign(r.w, { cards: [], beads: new Map() });
  await r.watch.tick();
  Object.assign(r.w, { cards, beads });
  await r.watch.tick();
  assert.deepEqual(r.told(), []);
});

test('AT-4 the bead in view is not told, then or later', async () => {
  const r = await settled();
  r.waits('sub-a1');
  r.w.seen = 'sub-a1';
  await r.watch.tick();
  r.w.seen = undefined;
  await r.watch.tick();
  assert.deepEqual(r.told(), []);
});

test('AT-5 a kind that is off is not told, nor when it is turned on again; with all three off nothing is looked at', async () => {
  const r = await settled();
  r.config.notifyApproval = 'off';
  r.waits('sub-a1');
  await r.watch.tick();
  r.config.notifyApproval = 'on';
  await r.watch.tick();
  assert.deepEqual(r.told(), []);
  r.config.notifyApproval = 'off';
  await r.watch.tick();
  r.waits('sub-a2');
  r.config.notifyApproval = 'on';
  await r.watch.tick();
  assert.deepEqual(r.told(), [], 'it came while the kind was off');
  for (const k of ['notifyApproval', 'notifyFailed', 'notifyReview'] as const) r.config[k] = 'off';
  const looks = r.w.looks;
  r.waits('sub-b2');
  await r.watch.tick();
  assert.equal(r.w.looks, looks);
  r.config.notifyApproval = 'on';
  await r.watch.tick();
  assert.deepEqual(r.told(), [], 'the first look after is silent');
  r.waits('sub-c3');
  await r.watch.tick();
  assert.equal(r.told().length, 1);
});

test('AT-1 a session that failed is told with its bead', async () => {
  const r = await settled();
  r.card('sub-a1');
  writeEntry(r.trackerDir, { sessionId: 's1', beadId: 'sub-a1', startedAt: '2026-01-01T00:00:00.000Z' });
  endTerminalSession(r.trackerDir, { beadId: 'sub-a1', sessionId: 's1', startedAt: '2026-01-01T00:00:00.000Z', failed: true });
  await r.watch.tick();
  await r.watch.tick();
  assert.deepEqual(r.told(), ['Session failed|sub-a1 Title sub-a1']);
});

test('AT-6 a desktop that refuses a notification costs one line in the log, and the event is not tried again', async () => {
  const r = await settled();
  let tried = 0;
  const watch = r.make(() => {
    tried++;
    throw new Error('refused');
  });
  r.waits('sub-a1');
  await watch.tick();
  await watch.tick();
  assert.deepEqual([tried, r.w.warned], [1, ['strand: notifications: refused']]);
});

test('AT-4 a look that fails tells nothing, forgets nothing and is said once', async () => {
  const r = await settled();
  r.waits('sub-a1');
  await r.watch.tick();
  r.told();
  r.w.broken = new Error('Beads unavailable');
  await r.watch.tick();
  await r.watch.tick();
  assert.equal(r.w.warned.length, 1);
  r.w.broken = undefined;
  await r.watch.tick();
  assert.deepEqual(r.told(), []);
});

test('AT-4 the memory of a bead goes some time after the bead, and an id that is no file name is left alone', async () => {
  const r = await settled();
  r.waits('sub-a1');
  r.waits('sub-b2');
  await r.watch.tick();
  const mine = () => r.files().filter((f) => f.includes('~')).map((f) => f.split('~')[0]);
  r.w.cards = r.w.cards.filter((c) => c.id !== 'sub-a1');
  r.w.beads.delete('sub-a1');
  await r.watch.tick();
  assert.deepEqual(mine(), ['sub-a1', 'sub-b2']);
  for (const f of r.files()) utimesSync(join(r.trackerDir, '.strand', 'notified', f), 0, 0);
  await r.watch.tick();
  assert.deepEqual(mine(), ['sub-b2']);
  assert.equal(claim(r.trackerDir, { id: '../evil', what: 'ci', key: 'k' }), false);
});
