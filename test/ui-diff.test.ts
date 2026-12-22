import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DiffFile } from '../src/core/diff.ts';
import { diffNotes, diffTotals, noCodeReason, openAtFirst, parseDiffView, statusLabel, type ShownDiff } from '../ui/src/lib/diff.ts';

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

test('files start open from the top until the line budget, the first one always', () => {
  const files = [file('a', { added: 30 }), file('bin', { patch: undefined }), file('b', { added: 30 }), file('c', { added: 60 }), file('d')];
  assert.deepEqual([...openAtFirst(files, 70)], ['a', 'b']);
  assert.deepEqual([...openAtFirst(files, 5)], ['a']);
});

test('the view is unified unless split was chosen', () => {
  assert.deepEqual(['split', 'unified', null, 'x'].map(parseDiffView), ['split', 'unified', 'unified', 'unified']);
});
