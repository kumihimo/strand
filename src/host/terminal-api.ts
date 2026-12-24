import type { ChatMode, ChatTarget } from '../core/chats.ts';
import type { TERMINAL_MODES } from '../core/naming.ts';
import type { IdleFacts } from './idle.ts';

/**
 * What a client of the session host shares with it: terminal shapes, limits and errors. No node-pty here, so the
 * desktop app can talk to the host without loading it (ADR 0036); `terminals.ts` owns the ptys.
 */

export type TerminalMode = (typeof TERMINAL_MODES)[number];

export type TerminalInfo = {
  id: string;
  /** The bead, or `chat:<scope>` for a manager chat, which is no bead's id (`chatKey` in core/chats.ts). */
  beadId: string;
  /** A manager chat's scope; absent for a bead's terminal. */
  chat?: string;
  mode: TerminalMode | ChatMode;
  startedAt: string;
  exited?: { code: number; at: string };
};

/** What a terminal runs: `strand work` for a bead, or `strand manage` for a manager chat. Nothing else (ADR 0017, ADR 0041). */
export type TerminalTarget = { beadId: string; mode: TerminalMode; chat?: undefined } | { chat: ChatTarget; mode: ChatMode; beadId?: undefined };

export const MAX_INPUT_BYTES = 64 * 1024;

export class TerminalLimitError extends Error {
  constructor(max: number) {
    super(`The limit of sessions is reached (${max}). Stop one, or change it under Settings > Claude Code.`);
    this.name = 'TerminalLimitError';
  }
}

/** A start or input the manager refuses because a value is malformed: a bead id, mode, session id, folder or size. */
export class TerminalInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalInputError';
  }
}

export class TerminalBusyError extends Error {
  constructor(what: 'bead' | 'chat' = 'bead') {
    super(`This ${what} has a live session already.`);
    this.name = 'TerminalBusyError';
  }
}

/** One line from an error, for messages shown in a pane. */
export function oneLine(e: unknown): string {
  const text = e instanceof Error ? e.message : String(e);
  return text.replace(/\s+/g, ' ').trim().slice(0, 300) || 'unknown error';
}

/** Whether a session is idle, and with `text` a line to type when it is (ADR 0057). */
export type IdleRequest = {
  /**
   * The session, then the ones it took over from by a /clear, newest first: a terminal is known by the session it began
   * with. `before` (ms): it took over then, so a terminal that began later runs something else.
   */
  sessions: { sessionId: string; before?: number }[];
  /** The beads its terminal may belong to. */
  beadIds: string[];
  text?: string;
} & IdleFacts;
