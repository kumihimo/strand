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
  assert.equal(endPrompt(2).text, 'Each session is asked to stop. What still runs after 10 seconds is ended by force.');
  assert.match(KILL_PROMPT.text, /not answering/);
});
