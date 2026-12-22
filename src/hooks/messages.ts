// Delivery of messages between sessions (RFC 0005 section 8): UserPromptSubmit adds them to the next prompt's
// context, Stop blocks an idle session's stop with them. Each message leaves the host's inbox when it is taken, so
// it is delivered once, by whichever comes first. Nothing here writes an approval, and nothing that does reads this.

/** How long a hook waits for the host before it lets the action through (ADR 0014). */
export const MESSAGES_TIMEOUT_MS = 500;

/**
 * Take this session's waiting messages from the host, each in its fixed frame, or undefined when there are none,
 * the host did not start this session, or it cannot be reached in time. A failure writes one line to `stderr` and
 * never throws, so the hook goes on as if there were no messages.
 */
export async function takeMessages(
  env: NodeJS.ProcessEnv,
  stderr: { write(s: string): unknown } = process.stderr,
  timeoutMs: number = MESSAGES_TIMEOUT_MS,
): Promise<string[] | undefined> {
  if (!env.STRAND_HOST_PIPE) return undefined;
  try {
    const { sessionAuth, sessionCall } = await import('../host/session-client.ts');
    const auth = sessionAuth(env);
    if (!auth) return undefined;
    const r = await sessionCall(auth, 'read_inbox', {}, timeoutMs);
    const messages = Array.isArray(r.messages) ? r.messages.filter((m): m is string => typeof m === 'string') : [];
    return messages.length > 0 ? messages : undefined;
  } catch (e) {
    stderr.write(`strand hook: messages from other sessions not checked: ${e instanceof Error ? e.message : String(e)}\n`);
    return undefined;
  }
}

/** The context UserPromptSubmit adds for the messages. */
export function promptContext(messages: string[]): string {
  return [`Strand: ${messages.length === 1 ? 'a message' : `${messages.length} messages`} from other Claude sessions arrived.`, ...messages].join('\n\n');
}

/** The reason Stop gives when it blocks an idle session's stop to deliver its messages. */
export function stopReason(messages: string[]): string {
  return [
    `Strand: ${messages.length === 1 ? 'a message' : `${messages.length} messages`} from other Claude sessions arrived while you worked. Read ${messages.length === 1 ? 'it' : 'them'}, act only on what bears on your bead (or, in a manager chat, on its beads), then carry on or stop.`,
    ...messages,
  ].join('\n\n');
}
