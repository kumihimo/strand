// Manager chats: Claude sessions that look after a scope (the workspace, an epic or a milestone) and work no single
// bead. Pure, with no Node imports: the CLI, the hooks, the session host and the cockpit share these rules.
import type { ListedBead } from './bd.ts';
import { ActionError, BEAD_ID, noBead } from './bead-rules.ts';
import { MILESTONE_TYPE, milestoneOf } from './milestones.ts';
import { typeName } from './names.ts';
import { parentOf, type Snapshot } from './snapshot.ts';

/** The scope of the chat for every open bead. No bead has this id: a bead id carries its prefix and a dash. */
export const WORKSPACE_SCOPE = 'workspace';

export const CHAT_KINDS = ['workspace', 'epic', 'milestone'] as const;
export type ChatKind = (typeof CHAT_KINDS)[number];

/** Which chat: `scope` is `workspace`, or the id of the epic or milestone. */
export type ChatTarget = { kind: ChatKind; scope: string };
export type Chat = ChatTarget & { title: string };

/** What a chat's terminal may run: `strand manage`, new or with `--resume`. */
export const CHAT_MODES = ['start', 'resume'] as const;
export type ChatMode = (typeof CHAT_MODES)[number];

/** The most sessions a chat offers to resume. */
export const CHAT_RESUME_MAX = 5;

/** The variables `strand manage` gives its session: the chat's scope, and the session id it started with. */
export const SCOPE_ENV = 'STRAND_MANAGER_SCOPE';
export const SESSION_ENV = 'STRAND_MANAGER_SESSION';

/** `workspace` or a well-formed bead id. */
export function isScope(v: unknown): v is string {
  return typeof v === 'string' && BEAD_ID.test(v);
}

/** A well-formed target, with nothing else in it. Whether the bead exists is chatOf's answer. */
export function isChatTarget(v: unknown): v is ChatTarget {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join(',') !== 'kind,scope') return false;
  if (!(CHAT_KINDS as readonly unknown[]).includes(o.kind) || !isScope(o.scope)) return false;
  return (o.kind === 'workspace') === (o.scope === WORKSPACE_SCOPE);
}

/**
 * How a chat's terminal is named where a bead's terminal carries the bead id. No bead id holds a colon, so nothing
 * that looks a bead's terminal up by id (this version or an older app) finds a chat.
 */
export const chatKey = (scope: string): string => `chat:${scope}`;

/** The arguments of `strand manage` that name the chat. */
export function manageArgs(c: ChatTarget): string[] {
  return c.kind === 'workspace' ? [] : [`--${c.kind}`, c.scope];
}

/** The chat's name: Claude's session name and the title of its pane. */
export function chatName(scope: string, title?: string): string {
  return scope === WORKSPACE_SCOPE ? 'Workspace chat' : `Chat: ${scope}${title ? ` ${title}` : ''}`;
}

/** The chat for an open epic or milestone. Throws an ActionError: `not-found` (no such one) or `refused` (closed). */
export function chatOf(s: Pick<Snapshot, 'beads'>, scope: string): Chat {
  const b = scope === WORKSPACE_SCOPE ? undefined : s.beads.get(scope);
  if (!b) throw new ActionError('not-found', noBead(scope));
  if (b.issue_type !== 'epic' && b.issue_type !== MILESTONE_TYPE) throw new ActionError('not-found', `${scope} is not an epic or a milestone.`);
  if (b.status === 'closed') throw new ActionError('refused', `${typeName(b.issue_type)} ${scope} is closed. Reopen it first.`);
  return { kind: b.issue_type as ChatKind, scope, title: b.title };
}

/** The beads a chat looks after, by id: every open bead, the epic's descendants, or the beads in the milestone. */
export function membersOf(s: Pick<Snapshot, 'beads'>, scope: string): ListedBead[] {
  const all = [...s.beads.values()];
  const milestone = s.beads.get(scope)?.issue_type === MILESTONE_TYPE;
  const under = (b: ListedBead): boolean => {
    const seen = new Set([b.id]);
    for (let p = parentOf(b); p !== undefined && !seen.has(p); ) {
      if (p === scope) return true;
      seen.add(p);
      const up = s.beads.get(p);
      p = up && parentOf(up);
    }
    return false;
  };
  const member = scope === WORKSPACE_SCOPE ? (b: ListedBead) => b.status !== 'closed' : milestone ? (b: ListedBead) => milestoneOf(b.labels) === scope : under;
  return all.filter((b) => b.id !== scope && member(b)).sort((a, b) => a.id.localeCompare(b.id));
}
