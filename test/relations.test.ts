import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BdError, Beads, type ListedBead } from '../src/core/bd.ts';
import { run } from '../src/core/exec.ts';
import { addLink, removeLink } from '../src/core/relations.ts';
import { baseEnv, runWith } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

type Dep = ListedBead['dependencies'][number];
const dep = (from: string, to: string, type: string): Dep => ({ issue_id: from, depends_on_id: to, type });

/** A fake tracker that keeps dependency rows like bd 1.2.2 does: one per direction, `relate` writes both. */
function tracker(ids: string[]) {
  const rows: Dep[] = [];
  const writes: string[] = [];
  const has = (from: string, to: string) => rows.some((r) => r.issue_id === from && r.depends_on_id === to);
  const beads = {
    listAll: async (): Promise<ListedBead[]> =>
      ids.map((id) => ({ id, title: id, status: 'open', priority: 2, issue_type: 'task', labels: [], dependencies: rows.filter((r) => r.issue_id === id) })),
    addDep: async (id: string, on: string) => {
      writes.push(`add ${id} ${on}`);
      if (reaches(on, id)) throw new BdError('bd dep add failed', 'Error: adding dependency would create a cycle\n');
      if (!has(id, on)) rows.push(dep(id, on, 'blocks'));
    },
    relate: async (a: string, b: string) => {
      writes.push(`relate ${a} ${b}`);
      rows.push(dep(a, b, 'relates-to'), dep(b, a, 'relates-to'));
    },
    removeDep: async (id: string, on: string) => {
      writes.push(`remove ${id} ${on}`);
      const i = rows.findIndex((r) => r.issue_id === id && r.depends_on_id === on);
      if (i >= 0) rows.splice(i, 1);
    },
  };
  // Is there a blocks path from `from` to `to`?
  function reaches(from: string, to: string, seen = new Set<string>()): boolean {
    if (from === to) return true;
    seen.add(from);
    return rows.some((r) => r.type === 'blocks' && r.issue_id === from && !seen.has(r.depends_on_id) && reaches(r.depends_on_id, to, seen));
  }
  const c = { beads, config: { trackerDir: '.' } } as never;
  return { c, rows, writes, deps: async (id: string) => (await beads.listAll()).find((b) => b.id === id)!.dependencies };
}

test('addLink and removeLink: A blocks B shows in B as blocked by A, then goes', async () => {
  const t = tracker(['t-a', 't-b']);
  await addLink(t.c, 't-a', { kind: 'blocks', target: 't-b' });
  assert.deepEqual(await t.deps('t-b'), [dep('t-b', 't-a', 'blocks')]);
  await removeLink(t.c, 't-a', { kind: 'blocks', target: 't-b' });
  assert.deepEqual(await t.deps('t-b'), []);
  // The same link from the other side.
  await addLink(t.c, 't-b', { kind: 'blocked-by', target: 't-a' });
  assert.deepEqual(await t.deps('t-b'), [dep('t-b', 't-a', 'blocks')]);
  await removeLink(t.c, 't-b', { kind: 'blocked-by', target: 't-a' });
  assert.deepEqual(t.rows, []);
});

test('addLink: a link that exists already writes nothing', async () => {
  const t = tracker(['t-a', 't-b']);
  await addLink(t.c, 't-a', { kind: 'blocks', target: 't-b' });
  await addLink(t.c, 't-a', { kind: 'blocks', target: 't-b' });
  await addLink(t.c, 't-a', { kind: 'related', target: 't-b' }).catch(() => undefined);
  assert.equal(t.writes.filter((w) => w.startsWith('add')).length, 1);
});

test('addLink refuses a cycle with bd\'s reason, and adds nothing', async () => {
  const t = tracker(['t-a', 't-b']);
  await addLink(t.c, 't-a', { kind: 'blocks', target: 't-b' });
  await assert.rejects(addLink(t.c, 't-b', { kind: 'blocks', target: 't-a' }), {
    name: 'ActionError',
    code: 'invalid',
    message: 'Error: adding dependency would create a cycle',
  });
  assert.deepEqual(t.rows, [dep('t-b', 't-a', 'blocks')]);
});

test('addLink refuses a link to the bead itself or to an unknown bead, before any write', async () => {
  const t = tracker(['t-a']);
  await assert.rejects(addLink(t.c, 't-a', { kind: 'blocks', target: 't-a' }), { code: 'invalid', message: 'A bead cannot link to itself.' });
  await assert.rejects(addLink(t.c, 't-a', { kind: 'related', target: 't-zzz' }), { code: 'invalid', message: 'Bead t-zzz was not found. It may be deleted, or the id is wrong.' });
  await assert.rejects(addLink(t.c, 't-a', { kind: 'blocks', target: '--help' }), { code: 'invalid', message: 'Enter a bead id.' });
  await assert.rejects(addLink(t.c, 't-nope', { kind: 'blocks', target: 't-a' }), { code: 'not-found', message: 'Bead t-nope was not found. It may be deleted, or the id is wrong.' });
  assert.deepEqual(t.writes, []);
});

test('related links show on both beads and go from both', async () => {
  const t = tracker(['t-a', 't-b']);
  await addLink(t.c, 't-a', { kind: 'related', target: 't-b' });
  assert.deepEqual(await t.deps('t-a'), [dep('t-a', 't-b', 'relates-to')]);
  assert.deepEqual(await t.deps('t-b'), [dep('t-b', 't-a', 'relates-to')]);
  // Removed from the other bead: both rows go.
  await removeLink(t.c, 't-b', { kind: 'related', target: 't-a' });
  assert.deepEqual(t.rows, []);
});

test('removeLink touches only the link of the kind asked for, and refuses one that is not there', async () => {
  const t = tracker(['t-a', 't-b']);
  await addLink(t.c, 't-a', { kind: 'blocks', target: 't-b' });
  await assert.rejects(removeLink(t.c, 't-a', { kind: 'related', target: 't-b' }), { code: 'refused', message: 'This link is gone already.' });
  await assert.rejects(removeLink(t.c, 't-a', { kind: 'blocked-by', target: 't-b' }), { code: 'refused', message: 'This link is gone already.' });
  assert.deepEqual(t.rows, [dep('t-b', 't-a', 'blocks')]);
});

test('a discovered-from link can be removed, and adding one is refused', async () => {
  const t = tracker(['t-a', 't-b']);
  t.rows.push(dep('t-a', 't-b', 'discovered-from'));
  await assert.rejects(addLink(t.c, 't-a', { kind: 'discovered-from', target: 't-b' }), { code: 'invalid', message: 'This kind of link can only be removed.' });
  await removeLink(t.c, 't-a', { kind: 'discovered-from', target: 't-b' });
  assert.deepEqual(t.rows, []);
});

const hasBd = await run('bd', ['--version']).then((r) => r.code === 0, () => false);

test('links against a real bd: blocks, the cycle reason, related both ways', { skip: hasBd ? false : 'bd not on PATH' }, async () => {
  const dir = join(tmpDir('strand-links-'), 'tracker');
  mkdirSync(dir, { recursive: true });
  await run('git', ['init', '-q'], { cwd: dir });
  const init = await runWith('bd', ['init', '--prefix', 't'], { cwd: dir, env: { ...baseEnv(), BD_NON_INTERACTIVE: '1' } });
  assert.equal(init.code, 0, init.stderr);
  const beads = new Beads(dir);
  const a = (await beads.create({ title: 'A', type: 'task', priority: 2 })).id;
  const b = (await beads.create({ title: 'B', type: 'task', priority: 2 })).id;
  const c = { beads, config: { trackerDir: dir } } as never;
  const deps = async (id: string) => (await beads.listAll()).find((x) => x.id === id)!.dependencies.map((d) => [d.issue_id, d.depends_on_id, d.type]);

  await addLink(c, a, { kind: 'blocks', target: b });
  assert.deepEqual(await deps(b), [[b, a, 'blocks']]);
  await assert.rejects(addLink(c, b, { kind: 'blocks', target: a }), { code: 'invalid', message: /cycle/ });
  await removeLink(c, a, { kind: 'blocks', target: b });
  assert.deepEqual(await deps(b), []);

  await addLink(c, a, { kind: 'related', target: b });
  assert.deepEqual(await deps(a), [[a, b, 'relates-to']]);
  assert.deepEqual(await deps(b), [[b, a, 'relates-to']]);
  await removeLink(c, b, { kind: 'related', target: a });
  assert.deepEqual([await deps(a), await deps(b)], [[], []]);
});
