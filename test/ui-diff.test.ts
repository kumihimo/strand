import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DiffFile } from '../src/core/diff.ts';
import { diffNotes, diffTotals, noCodeReason, afterAll, allFiles, codeHeight, parseDiffView, statusLabel, toggled, type ShownDiff } from '../ui/src/lib/diff.ts';

const file = (path: string, over: Partial<DiffFile> = {}): DiffFile => ({ path, status: 'modified', added: 1, removed: 1, patch: 'p', ...over });
const diff = (over: Partial<ShownDiff> = {}): ShownDiff => ({ state: 'diff', repo: 'app', files: [file('a')], total: 1, ...over });

test('AT-3 Uncommitted says that other beads in the folder share the changes', () => {
  assert.deepEqual(diffNotes(diff()), ['All uncommitted changes in app. Other beads worked on in this folder share them.']);
});

test("in worktree mode Uncommitted names the bead's own worktree, and shares nothing", () => {
  assert.deepEqual(diffNotes(diff({ own: true })), ["All uncommitted changes in this bead's own worktree of app."]);
});

test('Branch names the branch, what it is compared with, and the branches it leaves out', () => {
  assert.deepEqual(diffNotes(diff({ branch: 'feat/a', base: 'origin/main', others: ['feat/b'] })), [
    'What feat/a changed since it left origin/main.',
    'This bead also has the branch feat/b, not shown.',
  ]);
});

test('AT-5 a diff too large to show says so, and says when the list is cut', () => {
  const d = diff({ branch: 'b', base: 'origin/main', tooLarge: true, files: [file('a', { patch: undefined })], total: 1200 });
  assert.deepEqual(diffNotes(d).slice(1), ['This diff is too large to show here, so only its files are listed.', 'The first 1 of 1200 files are listed.']);
  assert.equal(diffTotals(d), '1200 files');
});

test('AT-5 a file with no code says why', () => {
  const none = (over: Partial<DiffFile>) => noCodeReason(file('a', { patch: undefined, ...over }));
  assert.equal(noCodeReason(file('a')), undefined);
  assert.match(none({ binary: true })!, /Binary/);
  assert.match(none({ tooLarge: true })!, /too large/);
  assert.match(none({ status: 'renamed', added: 0, removed: 0 })!, /Renamed/);
  assert.match(none({ status: 'added', added: 0, removed: 0 })!, /empty/);
  assert.match(none({ added: 0, removed: 0, modeChanged: true })!, /mode/);
  // What cannot be explained is never explained away.
  for (const f of [none({}), none({ added: undefined, removed: undefined }), none({ added: 2, modeChanged: true }), none({ status: 'renamed' }), none({ status: 'added' }), none({ status: 'type' })]) assert.match(f!, /could not be shown/);
  assert.equal(statusLabel(file('a', { status: 'type' })), 'type changed');
});

test('AT-4 the totals add up every file', () => {
  assert.equal(diffTotals(diff({ files: [file('a', { added: 3 }), file('b', { added: undefined, removed: undefined, binary: true })], total: 2 })), '2 files, 3 added, 1 removed');
});

test('AT-2 no file is open at first, and one button expands or collapses all that have code', () => {
  const files = [file('a'), file('bin', { patch: undefined, binary: true }), file('b')];
  const none: ReadonlySet<string> = new Set();
  assert.equal(allFiles(files, none), 'expand');
  assert.deepEqual([...afterAll(files, none)], ['a', 'b']);
  assert.equal(allFiles(files, new Set(['a'])), 'expand');
  assert.equal(allFiles(files, new Set(['a', 'b', 'gone'])), 'collapse');
  assert.deepEqual([...afterAll(files, new Set(['a', 'b']))], []);
  assert.equal(allFiles([files[1]!], none), undefined);
  assert.deepEqual([[...toggled(none, 'a')], [...toggled(new Set(['a', 'b']), 'a')]], [['a'], ['b']]);
});

test('the room kept for code counts its rows: side by side, a change is as high as its longer side', () => {
  const patch = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,4 @@\n same\n-old\n+new\n+more\n same\n\\ No newline at end of file\n';
  assert.deepEqual([codeHeight(patch, 'unified'), codeHeight(patch, 'split')], [16 + 6 * 18, 16 + 5 * 18]);
  // The row that names a part of the file, for each but one that starts the file, and one for a last line with no end.
  const parts = '@@ -1,2 +1,2 @@\n same\n-old\n+new\n@@ -40,2 +40,2 @@ name\n same\n-old\n\\ No newline at end of file\n+new\n';
  assert.deepEqual([codeHeight(parts, 'unified'), codeHeight(parts, 'split')], [16 + 32 + 7 * 18, 16 + 32 + 5 * 18]);
  // Two patches in one, for a type change.
  const gone = 'diff --git a/a b/a\n@@ -1 +0,0 @@\n-x\n';
  assert.equal(codeHeight(gone + gone, 'unified'), 2 * (16 + 18));
  // A line that starts with -- or ++ is code once the header is over.
  assert.equal(codeHeight('--- a/a\n+++ b/a\n@@ -1 +0,0 @@\n--- x\n', 'unified'), 16 + 18);
});

test('the view is unified unless split was chosen', () => {
  assert.deepEqual(['split', 'unified', null, 'x'].map(parseDiffView), ['split', 'unified', 'unified', 'unified']);
});
