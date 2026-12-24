import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Beads } from '../src/core/bd.ts';
import { createBead } from '../src/core/create-bead.ts';
import { EPIC_COLOURS, colourEdit, colourName, colourOf } from '../src/core/epic-colour.ts';

test('AT-2 an epic has the one colour its label names; an unknown one, or two, is automatic', () => {
  for (const c of EPIC_COLOURS) assert.equal(colourOf(['repo:a', `colour:${c}`]), c);
  for (const labels of [[], ['colour:'], ['colour:mauve'], ['colour:Red'], ['colour:red;background:url(x)'], ['colour:constructor'], ['colour:red', 'colour:blue'], ['colour:red', 'colour:mauve'], ['color:red']]) {
    assert.equal(colourOf(labels), undefined, labels.join(' '));
  }
  assert.equal(colourOf(['colour:red', 'colour:red']), 'red');
});

test('AT-1 a choice replaces every colour label, and automatic leaves none', () => {
  assert.deepEqual(colourEdit(['repo:a'], 'red'), { removeLabels: [], addLabels: ['colour:red'] });
  assert.deepEqual(colourEdit(['colour:red'], 'red'), { removeLabels: [], addLabels: [] });
  assert.deepEqual(colourEdit(['colour:red', 'colour:mauve', 'repo:a'], 'blue'), { removeLabels: ['colour:red', 'colour:mauve'], addLabels: ['colour:blue'] });
  assert.deepEqual(colourEdit(['colour:mauve'], ''), { removeLabels: ['colour:mauve'], addLabels: [] });
});

test('a colour is said by its name', () => {
  assert.equal(colourName('red'), 'Red');
  assert.equal(colourName(''), 'Automatic');
});

test('AT-1 a new epic takes a colour; other beads and unknown names are refused', async () => {
  const made: { labels?: string[] }[] = [];
  const beads = { list: async () => [], listAll: async () => [], create: async (i: { labels?: string[] }) => (made.push(i), { id: 't-1' }) } as unknown as Beads;
  await createBead({ beads }, { title: 'Reports', type: 'epic', colour: 'teal' });
  await createBead({ beads }, { title: 'Reports', type: 'epic', colour: '' });
  assert.deepEqual(made.map((m) => m.labels), [['colour:teal'], []]);
  await assert.rejects(createBead({ beads }, { title: 'Reports', type: 'epic', colour: 'mauve' }), /mauve is not a colour of an epic/);
  await assert.rejects(createBead({ beads }, { title: 'Reports', type: 'epic', colour: ['red'] }), /is not a colour of an epic/);
  await assert.rejects(createBead({ beads }, { title: 'MVP', type: 'milestone', colour: 'red' }), /Only an epic has a colour\./);
  assert.equal(made.length, 2);
});
