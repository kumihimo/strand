// What the Sessions menu says about the session host and End host (RFC 0005 section 6). Pure, unit-tested.

/** The line at the top of the Sessions menu while a host runs. */
export const hostLine = (running: number): string => `Session host: ${running} running`;

/** The confirm before End host: with live sessions it says what happens to them. */
export function endPrompt(running: number): string {
  if (running === 0) return 'End the session host?';
  return `End ${running} session${running === 1 ? '' : 's'}? Each Claude session is asked to stop, and anything still running after 10 s is killed.`;
}

/** The confirm before End host kills a host that does not answer. */
export const KILL_PROMPT = 'The session host is not answering. Kill it and every session it runs?';
