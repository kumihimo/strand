import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markdownHref, riskLevel, splitBreaks } from '../ui/src/lib/markdown.ts';

test('riskLevel: low, medium and high, case and spaces ignored', () => {
  assert.equal(riskLevel('low'), 'low');
  assert.equal(riskLevel(' Medium '), 'medium');
  assert.equal(riskLevel('HIGH'), 'high');
  assert.equal(riskLevel('med'), 'medium');
});

test('riskLevel: a combined cell takes its higher word', () => {
  assert.equal(riskLevel('medium/high'), 'high');
  assert.equal(riskLevel('low × medium'), 'medium');
  assert.equal(riskLevel('Low x Low'), 'low');
  assert.equal(riskLevel('high - low'), 'high');
});

test('riskLevel: any other cell is plain', () => {
  for (const t of ['', 'Rotate the key', 'low risk of loss', 'highway', 'n/a', 'medium/unknown', 'lowest']) assert.equal(riskLevel(t), undefined, t);
});

test('markdownHref: only http(s) links with a host are live', () => {
  assert.equal(markdownHref('https://example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(markdownHref('http://example.com'), 'http://example.com/');
  for (const h of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'mailto:a@b.c', '/relative', '#anchor', 'https://user:pw@example.com', undefined, '']) {
    assert.equal(markdownHref(h), undefined, String(h));
  }
});

test('splitBreaks: a single newline in text becomes a line break; code keeps its newlines', () => {
  const tree = {
    type: 'root',
    children: [
      { type: 'paragraph', children: [{ type: 'text', value: 'Given a\nWhen b\r\nThen c' }, { type: 'inlineCode', value: 'x\ny' }] },
      { type: 'code', value: 'line1\nline2' },
    ],
  };
  splitBreaks(tree);
  assert.deepEqual(tree.children[0], {
    type: 'paragraph',
    children: [
      { type: 'text', value: 'Given a' },
      { type: 'break' },
      { type: 'text', value: 'When b' },
      { type: 'break' },
      { type: 'text', value: 'Then c' },
      { type: 'inlineCode', value: 'x\ny' },
    ],
  });
  assert.deepEqual(tree.children[1], { type: 'code', value: 'line1\nline2' });
});
