// What the Sessions menu says about the session host and End host (RFC 0005 section 6). Pure, unit-tested.

import type { Question } from './question.ts';

/** The line at the top of the Sessions menu while a host runs. */
export const hostLine = (running: number): string => `Session host: ${running} running`;

/** The confirm before End host: with live sessions it says what happens to them. */
export function endPrompt(running: number): Question {
  const yes = { yes: 'End host', destructive: true };
  if (running === 0) return { title: 'End the session host?', text: 'It runs no sessions. The next session starts it again.', ...yes };
  return { title: `End ${running} session${running === 1 ? '' : 's'}?`, text: 'Each Claude session is asked to stop, and anything still running after 10 s is killed.', ...yes };
}

/** The confirm before End host kills a host that does not answer. */
export const KILL_PROMPT: Question = { title: 'Kill the session host?', text: 'It is not answering. Every session it runs is killed with it.', yes: 'Kill host', destructive: true };
