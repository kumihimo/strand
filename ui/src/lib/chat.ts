import type { TerminalInfo } from '../../../src/host/terminal-api.ts';
import type { ChatKind } from '../../../src/core/chats.ts';
import { resumeLabel } from './terminal.ts';
import type { Question } from './question.ts';

/** The chat the panel shows. `kind` and `title` are unknown when it is opened from the Sessions menu. */
export type OpenChat = { scope: string; kind?: ChatKind; title?: string };

/** The manager chats: which are live, and how to open one beside the page. */
export type ChatProps = { liveChats: ReadonlySet<string>; onOpenChat: (chat: OpenChat) => void };

/** The scopes whose manager chat has a live terminal. */
export function liveChats(terminals: TerminalInfo[]): Set<string> {
  return new Set(terminals.flatMap((t) => (t.chat !== undefined && !t.exited ? [t.chat] : [])));
}

/** The terminal the panel shows for a chat: the live one, else the last ended one that is not in `hidden`. */
export function chatTerminal(terminals: TerminalInfo[], scope: string, hidden: ReadonlySet<string>): TerminalInfo | undefined {
  const mine = terminals.filter((t) => t.chat === scope && !hidden.has(t.id)).sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return mine.find((t) => !t.exited) ?? mine[0];
}

/** What Release asks first. A session with no end and no cockpit terminal looks live somewhere else. */
export function releaseQuestion(sessions: { endedAt?: string }[]): Question {
  const elsewhere = sessions.some((s) => !s.endedAt)
    ? ' A session of this chat may still be running outside the cockpit. Release does not stop it: what it says from now on is archived when it ends.'
    : '';
  return { title: 'Release this chat?', text: `Its sessions can no longer be resumed, and the next start is a new conversation. The transcripts are archived.${elsewhere}`, yes: 'Release' };
}

/** The Resume options, in the server's order (newest first). */
export function resumeOptions(sessions: { sessionId: string; startedAt: string; endedAt?: string }[]): { sessionId: string; label: string }[] {
  return sessions.map((s) => ({ sessionId: s.sessionId, label: resumeLabel(s) }));
}
