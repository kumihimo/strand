// The "needs you" mark on the session index entry: set when a session stops and waits for the engineer,
// cleared when it works again. The cockpit shows it on the bead's card.
// Nothing here throws (ADR 0014): an error goes to stderr and the hook's own work goes on.
// No bd call, no network, no git: one small file read, and a write only when the mark changes.
import { createHash } from 'node:crypto';
import { enter } from '../core/presence.ts';
import { worktreeAt } from '../core/worktree.ts';
import { clearNeedsYou, endAgent, entryFor, markDialog, markNeedsYou, markPrompt, type Asker } from '../core/sessions.ts';

/** `trackerDir` may be a getter that loads the config, so it is read inside the try. */
type Where = { trackerDir: string };

function log(event: string, e: unknown): void {
  process.stderr.write(`strand hook ${event}: session mark: ${e instanceof Error ? e.message : String(e)}\n`);
}

/** What a hook says of who ran it. */
export type AskerInput = { agent_id?: unknown; tool_name?: unknown; tool_input?: unknown };

/** The subagent that a hook ran in, and which tool call it is about, as a short hash. Nothing for the session itself. */
function askerOf(input: AskerInput): Asker {
  if (typeof input?.agent_id !== 'string' || !input.agent_id) return {};
  return {
    agent: input.agent_id.replace(/[^\w-]/g, '').slice(0, 64) || 'agent',
    ...(input.tool_name === undefined ? {} : { call: createHash('sha256').update(JSON.stringify([input.tool_name, input.tool_input])).digest('hex').slice(0, 16) }),
  };
}

/**
 * The session waits for the engineer: in a dialog when `waits` is true, at its prompt after its turn when it is false,
 * in either with 'idle'. A session with no index entry (no bead) is left alone.
 */
export function markWaiting(where: Where, sessionId: unknown, event: string, waits: boolean | 'idle' = false): void {
  try {
    if (typeof sessionId === 'string' && sessionId) markNeedsYou(where.trackerDir, sessionId, new Date(), waits);
  } catch (e) {
    log(event, e);
  }
}

/** Claude Code is about to show a dialog: the keys from now on may be an answer (ADR 0057). */
export function markAsking(where: Where, sessionId: unknown, event: string, by: AskerInput = {}): void {
  try {
    if (typeof sessionId === 'string' && sessionId) markDialog(where.trackerDir, sessionId, new Date(), askerOf(by));
  } catch (e) {
    log(event, e);
  }
}

/** The session works again. */
export function clearWaiting(where: Where, sessionId: unknown, event: string, by: AskerInput = {}): void {
  try {
    if (typeof sessionId === 'string' && sessionId) clearNeedsYou(where.trackerDir, sessionId, new Date(), askerOf(by));
  } catch (e) {
    log(event, e);
  }
}

/** A prompt was sent: the session works again. */
export function markPrompted(where: Where, sessionId: unknown, event: string): void {
  try {
    if (typeof sessionId === 'string' && sessionId) markPrompt(where.trackerDir, sessionId);
  } catch (e) {
    log(event, e);
  }
}

/**
 * The session is in a bead's worktree (ADR 0043), so `strand archive` leaves that folder alone. Any session, with a bead
 * or not. Each hook says it again: a session can move into a worktree later, and one that falls silent stops counting.
 */
export function markPresent(where: Where & { workspaceRoot?: string }, sessionId: unknown, cwd: unknown, event: string): void {
  try {
    if (typeof sessionId !== 'string' || !sessionId || typeof cwd !== 'string' || !cwd || !where.workspaceRoot) return;
    const dir = worktreeAt(where.workspaceRoot, cwd);
    if (dir) enter(where.trackerDir, sessionId, dir);
  } catch (e) {
    log(event, e);
  }
}

export type NotificationInput = { session_id: string; notification_type?: string };

/**
 * Notices that do not ask the engineer for anything (the types in the Claude Code hooks reference).
 * The ones that do: permission_prompt, idle_prompt, elicitation_dialog, elicitation_url_dialog, agent_needs_input.
 * A type this list does not know marks the session: a spare marker costs less than a missed question.
 */
const NOT_WAITING = new Set([
  'auth_success',
  'auth_storage_failure',
  'elicitation_complete',
  'elicitation_response',
  'agent_completed',
  'quota_auto_resume_fired',
  'quota_auto_resume_stale',
  'quota_auto_resume_disabled',
  'plugin_notification',
]);

/**
 * Notification: Claude Code asks for permission, shows a dialog, or has been idle waiting for input. Every type but
 * idle_prompt is a dialog, a type this file does not know too: typing nothing costs less than answering a dialog.
 * idle_prompt comes for a dialog that nobody answers too, so it never takes the dialog mark away: only the next prompt,
 * a tool that ran and the end of the turn do.
 */
export async function onNotification(input: NotificationInput, where: Where): Promise<void> {
  if (typeof input?.notification_type === 'string' && NOT_WAITING.has(input.notification_type)) return;
  const idle = input?.notification_type === 'idle_prompt';
  if (idle && promptJustNow(where, input.session_id)) return;
  markWaiting(where, input?.session_id, 'Notification', idle ? 'idle' : true);
}

/** The dialogs that PreToolUse tells of. */
const TOLD_BEFORE = new Set(['ExitPlanMode', 'AskUserQuestion']);

/** PermissionRequest: Claude Code is about to ask for a permission. It only writes down when, and decides nothing. */
export async function onPermissionRequest(input: { session_id: string; tool_name?: string } & AskerInput, where: Where): Promise<void> {
  if (!TOLD_BEFORE.has(input?.tool_name ?? '')) markAsking(where, input?.session_id, 'PermissionRequest', input);
}

/** PostToolUseFailure: a tool ran and failed, so whatever was asked before it was answered. */
export async function onPostToolUseFailure(input: { session_id: string } & AskerInput, where: Where): Promise<void> {
  clearWaiting(where, input?.session_id, 'PostToolUseFailure', input);
}

/** SubagentStop: whatever that agent asked is over. */
export async function onSubagentStop(input: { session_id: string } & AskerInput, where: Where): Promise<void> {
  try {
    const { agent } = askerOf(input);
    if (agent && typeof input.session_id === 'string' && input.session_id) endAgent(where.trackerDir, input.session_id, agent);
  } catch (e) {
    log('SubagentStop', e);
  }
}

/** Claude Code says it is idle after a minute. A prompt sent since then has made that untrue. */
const IDLE_AFTER_MS = 30_000;

function promptJustNow(where: Where, sessionId: unknown): boolean {
  try {
    const at = typeof sessionId === 'string' && sessionId ? entryFor(where.trackerDir, sessionId)?.prompt?.at : undefined;
    const age = at === undefined ? -1 : Date.now() - Date.parse(at);
    return age >= 0 && age < IDLE_AFTER_MS;
  } catch {
    return false; // markWaiting says what is wrong.
  }
}
