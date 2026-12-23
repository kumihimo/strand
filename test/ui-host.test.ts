import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endPrompt, hostLine, KILL_PROMPT } from '../ui/src/lib/host.ts';

test('the Sessions menu says how many sessions the host runs', () => {
  assert.equal(hostLine(0), 'Session host: 0 running');
  assert.equal(hostLine(3), 'Session host: 3 running');
});

test('End host confirms with the number of sessions and what happens to them', () => {
  assert.equal(endPrompt(0).title, 'End the session host?');
  assert.equal(endPrompt(1).title, 'End 1 session?');
  assert.equal(endPrompt(2).title, 'End 2 sessions?');
  assert.equal(endPrompt(2).text, 'Each Claude session is asked to stop, and anything still running after 10 s is killed.');
  assert.match(KILL_PROMPT.text, /not answering/);
});
