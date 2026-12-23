import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { copyText } from '../ui/src/lib/copy.ts';
import { UI } from './fixtures/jsx.ts';

test('AT-1 the clipboard gets the text as it is, and the answer is yes', async () => {
  const got: string[] = [];
  assert.equal(await copyText('demo-a1b.12', { writeText: async (t) => void got.push(t) }), true);
  assert.deepEqual(got, ['demo-a1b.12']);
});

test('AT-2 a refused or missing clipboard is an answer, not an error', async () => {
  assert.equal(await copyText('demo-1', { writeText: () => Promise.reject(new Error('denied')) }), false);
  assert.equal(await copyText('demo-1', { writeText: () => { throw new Error('denied'); } }), false);
  // Node has a navigator with no clipboard, as a page has that is not on a secure address.
  assert.equal(await copyText('demo-1'), false);
});

test('AT-5 one place writes to the clipboard', () => {
  const files = readdirSync(UI, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f));
  assert.deepEqual(files.filter((f) => /clipboard|execCommand/i.test(readFileSync(path.join(UI, f), 'utf8'))), [path.join('lib', 'copy.ts')]);
});
