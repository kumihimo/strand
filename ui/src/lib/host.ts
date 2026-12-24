// What the Sessions menu says about the session host and End host (RFC 0005 section 6). Pure, unit-tested.

import type { Question } from './question.ts';

/** The line at the top of the Sessions menu while a host runs. */
export const hostLine = (running: number): string => `Session host: ${running} running`;

/** The confirm before End session host: with live sessions it says what happens to them. */
export function endPrompt(running: number): Question {
  const yes = { yes: 'End session host', destructive: true };
  if (running === 0) return { title: 'End the session host?', text: 'It runs no sessions. The next session starts it again.', ...yes };
  return { title: `End ${running} session${running === 1 ? '' : 's'}?`, text: 'Each session is asked to stop. What still runs after 10 seconds is ended by force.', ...yes };
}

/** The confirm before End session host ends a host that does not answer. */
export const KILL_PROMPT: Question = { title: 'End the session host now?', text: 'It is not answering. Every session it runs ends with it, at once.', yes: 'End now', destructive: true };
