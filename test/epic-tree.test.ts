import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ListedBead } from '../src/core/bd.ts';
import { epicTree } from '../src/cockpit/epic-tree.ts';
import { Model } from '../src/cockpit/model.ts';
import { buildCtx } from '../src/cli/ctx.ts';
import { baseEnv } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

type Dep = [type: string, on: string];
const bead = (id: string, o: { type?: string; parent?: string; status?: string; deps?: Dep[] } = {}): ListedBead => ({
  id,
  title: `Title of ${id}`,
  status: o.status ?? 'open',
  priority: 2,
  issue_type: o.type ?? 'task',
  labels: [],
  ...(o.parent ? { parent: o.parent } : {}),
  dependencies: (o.deps ?? []).map(([type, on]) => ({ issue_id: id, depends_on_id: on, type })),
});

/** The tree as the model gives it, from one list of beads, and how often it read them. */
async function treeOf(id: string, all: ListedBead[]) {
  const ws = tmpDir('strand-tree-');
  const ctx = buildCtx({ ...baseEnv(), STRAND_WORKSPACE: ws, XDG_CONFIG_HOME: ws, APPDATA: ws, HOME: ws, USERPROFILE: ws }, { out: () => {}, err: () => {} });
  let reads = 0;
  const beads = { listAll: async () => (reads++, all) } as unknown as typeof ctx.beads;
  const model = new Model({ ...ctx, beads });
  const tree = await model.epicTree(id);
  await model.epics();
  return { tree, reads };
}
const links = (t: { links: { kind: string; from: string; to: string }[] }) => t.links.map((l) => `${l.kind} ${l.from}>${l.to}`).sort();
const shown = (t: { nodes: { card: { id: string }; outside?: boolean }[] }) => t.nodes.map((n) => `${n.card.id}${n.outside ? ' out' : ''}`).sort();

test('AT-3 the tree of an epic has its beads and their links, from the one that comes first, in one read', async () => {
  const { tree, reads } = await treeOf('e', [
    bead('e', { type: 'epic' }),
    bead('a', { parent: 'e', deps: [['parent-child', 'e']] }),
    bead('b', { parent: 'e', deps: [['blocks', 'a'], ['relates-to', 'c'], ['discovered-from', 'a']] }),
    bead('c', { parent: 'e', status: 'closed', deps: [['relates-to', 'b']] }),
    bead('far', { deps: [['blocks', 'farther']] }),
    bead('farther'),
  ]);
  assert.deepEqual(shown(tree), ['a', 'b', 'c', 'e']);
  assert.deepEqual(links(tree), ['blocks a>b', 'parent e>a', 'parent e>b', 'parent e>c', 'related b>c']);
  assert.equal(tree.nodes[0]!.card.id, 'e', 'the epic comes first');
  assert.equal(reads, 1);
});

test('AT-4 a bead of another epic that blocks, waits on or relates to one inside is in it, marked as outside; no further ones', async () => {
  const { tree } = await treeOf('e', [
    bead('e', { type: 'epic', parent: 'top', deps: [['blocks', 'e2']] }),
    bead('top', { type: 'epic' }),
    bead('e2', { type: 'epic' }),
    bead('in', { parent: 'e', deps: [['blocks', 'before'], ['related', 'like']] }),
    bead('before', { parent: 'e2', deps: [['blocks', 'too-far'], ['blocks', 'like']] }),
    bead('after', { parent: 'e2', deps: [['blocks', 'in']] }),
    bead('like'),
    bead('too-far'),
  ]);
  assert.deepEqual(shown(tree), ['after out', 'before out', 'e', 'e2 out', 'in', 'like out']);
  assert.deepEqual(links(tree), ['blocks before>in', 'blocks e2>e', 'blocks in>after', 'blocks like>before', 'parent e2>after', 'parent e2>before', 'parent e>in', 'related in>like']);
});

test('AT-5 two parents, an epic under it, a link to itself or to no bead, and an empty epic', async () => {
  const all = [
    bead('e', { type: 'epic' }),
    bead('other', { type: 'epic' }),
    bead('sub', { type: 'epic', parent: 'e' }),
    bead('under', { parent: 'sub' }),
    bead('two', { parent: 'e', deps: [['parent-child', 'e'], ['parent-child', 'other']] }),
    bead('odd', { parent: 'e', deps: [['blocks', 'odd'], ['blocks', 'gone'], ['related', 'gone']] }),
  ];
  const { tree } = await treeOf('e', all);
  assert.deepEqual(shown(tree), ['e', 'odd', 'other out', 'sub', 'two']);
  assert.deepEqual(links(tree), ['parent e>odd', 'parent e>sub', 'parent e>two', 'parent other>two']);
  assert.equal(tree.lost, 3);
  assert.deepEqual(tree.nodes.find((n) => n.card.id === 'sub')!.under, { all: 1, rest: 1 });
  assert.equal(tree.nodes[0]!.under, undefined);
  // The other parent's list does not have the bead, so its tree marks it.
  assert.deepEqual(shown((await treeOf('other', all)).tree), ['other', 'two out']);
  assert.deepEqual(shown((await treeOf('sub', all)).tree), ['sub', 'under']);
  const empty = (await treeOf('e', [bead('e', { type: 'epic' })])).tree;
  assert.deepEqual([shown(empty), links(empty), empty.lost], [['e'], [], 0]);
});

test('AT-4 what is under an epic of this one is inside: drawn when a link leads to it, else counted on that epic', async () => {
  const { tree } = await treeOf('e', [
    bead('e', { type: 'epic' }),
    bead('b', { parent: 'e', deps: [['blocks', 'x']] }),
    bead('s', { type: 'epic', parent: 'e' }),
    bead('x', { parent: 's', deps: [['blocks', 'x2']] }),
    bead('x2', { parent: 's2' }),
    bead('s2', { type: 'epic', parent: 's' }),
    bead('quiet', { parent: 's', deps: [['blocks', 'nope'], ['waits-for', 'x']] }),
    bead('deep', { parent: 's2', deps: [['related', 'far']] }),
    bead('far'),
  ]);
  // `deep` is not linked to the rest, but to a bead outside.
  assert.deepEqual(shown(tree), ['b', 'deep', 'e', 'far out', 's', 's2', 'x', 'x2']);
  assert.deepEqual(links(tree), ['blocks x2>x', 'blocks x>b', 'parent e>b', 'parent e>s', 'parent s2>deep', 'parent s2>x2', 'parent s>s2', 'parent s>x', 'related deep>far']);
  assert.deepEqual(tree.nodes.filter((n) => n.under).map((n) => [n.card.id, n.under]), [['s', { all: 3, rest: 1 }], ['s2', { all: 2, rest: 0 }]]);
  assert.equal(tree.lost, 0, 'the links of a bead that is not drawn are not missed');
});

test('AT-5 epics that are under each other end the walk', async () => {
  const { tree } = await treeOf('e', [bead('e', { type: 'epic', parent: 's' }), bead('s', { type: 'epic', parent: 'e' }), bead('x', { parent: 's', deps: [['blocks', 'b']] }), bead('b', { parent: 'e' })]);
  assert.deepEqual(shown(tree), ['b', 'e', 's', 'x']);
});

test('AT-3 conditional-blocks holds a bead as blocks does; waits-for waits for the beads under another, so it is counted', async () => {
  const { tree } = await treeOf('e', [
    bead('e', { type: 'epic' }),
    bead('a', { parent: 'e' }),
    bead('b', { parent: 'e', deps: [['conditional-blocks', 'a'], ['blocks', 'a']] }),
    bead('c', { parent: 'e', deps: [['waits-for', 'far'], ['waits-for', 'gone']] }),
    bead('far'),
  ]);
  assert.deepEqual(shown(tree), ['a', 'b', 'c', 'e']);
  assert.deepEqual(links(tree), ['blocks a>b', 'parent e>a', 'parent e>b', 'parent e>c']);
  assert.deepEqual([tree.gates, tree.lost], [1, 1]);
});

test('AT-5 a cycle and a pair that relates both ways give each bead and each link once', async () => {
  const { tree } = await treeOf('e', [
    bead('e', { type: 'epic', parent: 'a' }),
    bead('a', { parent: 'e', deps: [['blocks', 'b'], ['blocks', 'b'], ['related', 'b']] }),
    bead('b', { parent: 'e', deps: [['blocks', 'a'], ['relates-to', 'a']] }),
  ]);
  assert.deepEqual(shown(tree), ['a', 'b', 'e']);
  assert.deepEqual(links(tree), ['blocks a>b', 'blocks b>a', 'parent a>e', 'parent e>a', 'parent e>b', 'related a>b']);
});

test('only an epic has a tree', async () => {
  for (const id of ['t', 'nope']) await assert.rejects(treeOf(id, [bead('t')]), { code: 'NOT_FOUND' });
  assert.equal(epicTree('nope', new Map(), new Map(), new Map()), undefined);
});
