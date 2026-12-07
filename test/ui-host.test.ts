import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endPrompt, hostLine, KILL_PROMPT } from '../ui/src/lib/host.ts';

test('the Sessions menu says how many sessions the host runs', () => {
  assert.equal(hostLine(0), 'Session host: 0 running');
  assert.equal(hostLine(3), 'Session host: 3 running');
});

test('End host confirms with the number of sessions and what happens to them', () => {
  assert.equal(endPrompt(0), 'End the session host?');
  assert.equal(endPrompt(1), 'End 1 session? Each Claude session is asked to stop, and anything still running after 10 s is killed.');
  assert.equal(endPrompt(2), 'End 2 sessions? Each Claude session is asked to stop, and anything still running after 10 s is killed.');
  assert.match(KILL_PROMPT, /not answering/);
});
