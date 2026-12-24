import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DiffFile } from '../src/core/diff.ts';
import { MAX_LEVELS, fileTree, nodeLabel, treeMove, treeRows, type TreeNode } from '../ui/src/lib/file-tree.ts';

const file = (path: string, over: Partial<DiffFile> = {}): DiffFile => ({ path, status: 'modified', added: 1, removed: 0, patch: 'x', ...over });
const NONE: ReadonlySet<string> = new Set();
/** The tree as lines, two spaces a level, folders with a slash at the end. */
const drawn = (paths: string[], closed = NONE) => treeRows(fileTree(paths.map((p) => file(p))), closed).map((r) => `${'  '.repeat(r.level - 1)}${r.name}${r.open === undefined ? '' : '/'}`);
const everyFile = (nodes: TreeNode[]): string[] => nodes.flatMap((n) => (n.kind === 'file' ? [n.file.path] : everyFile(n.children)));

test('AT-3 folders come first, then files, each by name in natural order', () => {
  assert.deepEqual(drawn(['b.ts', 'img10.png', 'img2.png', 'A.ts', 'src/z.ts', 'src/lib/a.ts', 'docs/x.md']), ['docs/', '  x.md', 'src/', '  lib/', '    a.ts', '  z.ts', 'A.ts', 'b.ts', 'img2.png', 'img10.png']);
});

test('AT-3 a chain of folders with nothing else in them is one row', () => {
  assert.deepEqual(drawn(['src/core/deep/a.ts', 'src/core/deep/b.ts']), ['src/core/deep/', '  a.ts', '  b.ts']);
  assert.deepEqual(drawn(['src/core/a.ts', 'src/cli/b.ts']), ['src/', '  cli/', '    b.ts', '  core/', '    a.ts']);
});

test('AT-4 every folder starts open, and a closed one hides what is in it', () => {
  const tree = fileTree(['src/core/a.ts', 'src/b.ts', 'c.ts'].map((p) => file(p)));
  const open = treeRows(tree, NONE);
  assert.deepEqual(open.filter((r) => r.open !== undefined).map((r) => r.open), [true, true]);
  assert.deepEqual(treeRows(tree, new Set([open[0]!.key])).map((r) => [r.name, r.open]), [['src', false], ['c.ts', undefined]]);
});

test('AT-8 what a row says to a screen reader', () => {
  const say = (f: DiffFile) => nodeLabel(fileTree([f])[0]!);
  assert.equal(say(file('a.ts', { added: 7, removed: 3 })), 'a.ts, Modified, 7 added, 3 removed');
  assert.equal(say(file('b.md', { status: 'renamed', from: 'docs/a.md', added: 0, patch: undefined })), 'b.md, Renamed from docs/a.md, 0 added, 0 removed');
  assert.equal(say(file('p.png', { status: 'added', binary: true, added: undefined, removed: undefined, patch: undefined })), 'p.png, Added, Binary');
  assert.equal(say(file('big.ts', { status: 'deleted', tooLarge: true, added: 0, removed: 9000, patch: undefined })), 'big.ts, Deleted, Too large, 0 added, 9000 removed');
  assert.equal(nodeLabel(fileTree([file('src/core/a.ts')])[0]!), 'src/core');
});

test('AT-8 names from a repo are only names', () => {
  const odd = ['__proto__/constructor/a.ts', 'constructor', 'a b/"q" \'s\'.ts', 'שלום/א.ts', '日本/語.ts', `${'long'.repeat(60)}.ts`, 'toString/hasOwnProperty'];
  assert.deepEqual(everyFile(fileTree(odd.map((p) => file(p)))).sort(), [...odd].sort());
  assert.ok(drawn(odd).includes('__proto__/constructor/'));
  assert.equal(({} as Record<string, unknown>).a, undefined);
});

test('AT-8 a deleted file and the folder that took its name are two rows', () => {
  const rows = treeRows(fileTree([file('lib', { status: 'deleted' }), file('lib/a.ts')]), NONE);
  assert.deepEqual(rows.map((r) => r.name), ['lib', 'a.ts', 'lib']);
  assert.equal(new Set(rows.map((r) => r.key)).size, 3);
});

test('names that differ only in case keep one order', () => {
  assert.deepEqual(drawn(['readme', 'README', 'Readme']), drawn(['Readme', 'readme', 'README']));
});

test('a path of thousands of folders neither fails nor nests without end', () => {
  const paths = Array.from({ length: 1000 }, (_, i) => `${'d/'.repeat(i)}f`);
  const rows = treeRows(fileTree([...paths, `${'x/'.repeat(5000)}y`].map((p) => file(p))), NONE);
  assert.ok(Math.max(...rows.map((r) => r.level)) <= MAX_LEVELS + 1);
  assert.equal(rows.filter((r) => r.open === undefined).length, 1001);
});

test('AT-9 the keys of a tree', () => {
  const tree = fileTree(['src/core/a.ts', 'src/b.ts', 'c.ts'].map((p) => file(p)));
  const rows = treeRows(tree, NONE); // src, core, a.ts, b.ts, c.ts
  const names = new Map(rows.map((r) => [r.key, r.name]));
  const move = (at: string, key: string, shown = rows) => {
    const m = treeMove(shown, shown.find((r) => r.name === at)!.key, key);
    return m && ('go' in m ? names.get(m.go) : `fold ${names.get(m.fold)}`);
  };
  assert.deepEqual(['ArrowDown', 'ArrowUp', 'Home', 'End'].map((k) => move('core', k)), ['a.ts', 'src', 'src', 'c.ts']);
  assert.deepEqual([move('c.ts', 'ArrowDown'), move('src', 'ArrowUp')], [undefined, undefined]);
  // Right goes in, Left folds and then goes out.
  assert.deepEqual([move('src', 'ArrowRight'), move('a.ts', 'ArrowRight'), move('core', 'ArrowLeft'), move('a.ts', 'ArrowLeft'), move('c.ts', 'ArrowLeft')], ['core', undefined, 'fold core', 'core', undefined]);
  const folded = treeRows(tree, new Set([rows[1]!.key]));
  assert.deepEqual([move('core', 'ArrowRight', folded), move('core', 'ArrowLeft', folded)], ['fold core', 'src']);
  // A letter goes to the next row that starts with it, round the end.
  assert.deepEqual([move('src', 'c'), move('core', 'C'), move('c.ts', 'c'), move('src', 'z'), move('src', 'Enter'), move('src', ' ')], ['core', 'c.ts', 'core', undefined, undefined, undefined]);
  assert.equal(treeMove([], '', 'End'), undefined);
});
