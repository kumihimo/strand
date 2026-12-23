import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBead } from '../src/core/create-bead.ts';
import type { Bead } from '../src/core/bd.ts';

const NOW = Date.parse('2026-11-30T12:00:00Z');
const ago = (s: number) => new Date(NOW - s * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

const listed = (over: Partial<Bead> & { created_at?: string }): Bead =>
  ({ id: 'x-1', title: 'Fix it', status: 'open', priority: 2, issue_type: 'bug', labels: [], parent: 'x-e', dependencies: [], ...over }) as Bead;

/** A fake Beads: `list` returns `rows` (or throws), `create` records its calls. */
function fake(rows: Bead[] | Error) {
  const created: unknown[] = [];
  const beads = {
    // The parent of every bead here.
    listAll: async () => [listed({ id: 'x-e', issue_type: 'epic', parent: undefined })],
    async list() {
      if (rows instanceof Error) throw rows;
      return rows;
    },
    async create(i: unknown) {
      created.push(i);
      return listed({ id: 'x-new' });
    },
  };
  return { ctx: { beads } as never, created };
}

const input = { title: 'Fix it', type: 'bug', parent: 'x-e' };

test('a retry after a timed-out create returns the bead the first call filed', async () => {
  const { ctx, created } = fake([listed({ id: 'x-1', created_at: ago(10) })]);
  const bead = await createBead(ctx, input, undefined, { now: () => NOW });
  assert.equal(bead.id, 'x-1');
  assert.equal(created.length, 0);
});

test('the title match ignores surrounding spaces', async () => {
  const { ctx, created } = fake([listed({ id: 'x-1', created_at: ago(10) })]);
  const bead = await createBead(ctx, { ...input, title: '  Fix it ' }, undefined, { now: () => NOW });
  assert.equal(bead.id, 'x-1');
  assert.equal(created.length, 0);
});

for (const [name, row] of [
  ['created more than 60 s ago', listed({ created_at: ago(120) })],
  ['under another parent', listed({ parent: 'x-other', created_at: ago(10) })],
  ['of another type', listed({ issue_type: 'task', created_at: ago(10) })],
  ['with another title', listed({ title: 'Fix that', created_at: ago(10) })],
  ['closed', listed({ status: 'closed', created_at: ago(10) })],
  ['with no created_at', listed({})],
] as const) {
  test(`a same-title bead ${name} does not stop the create`, async () => {
    const { ctx, created } = fake([row]);
    const bead = await createBead(ctx, input, undefined, { now: () => NOW });
    assert.equal(bead.id, 'x-new');
    assert.equal(created.length, 1);
  });
}

test('a bead with no parent matches only a bead with no parent', async () => {
  const { ctx, created } = fake([listed({ id: 'x-1', issue_type: 'epic', parent: undefined, created_at: ago(5) })]);
  const bead = await createBead(ctx, { title: 'Fix it', type: 'epic' }, undefined, { now: () => NOW });
  assert.equal(bead.id, 'x-1');
  assert.equal(created.length, 0);
});

test('when bd list fails, the create goes ahead', async () => {
  const { ctx, created } = fake(new Error('bd did not answer within 20 s'));
  const bead = await createBead(ctx, input, undefined, { now: () => NOW });
  assert.equal(bead.id, 'x-new');
  assert.equal(created.length, 1);
});
