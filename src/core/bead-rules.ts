// The rules for the bead actions (delete, close as won't do, reopen, links, comments). Pure, with no Node imports:
// the cockpit UI imports them to show the same verdict the server enforces.
import type { ListedBead } from './bd.ts';
import { branchesOf, prsOf } from './facts.ts';

/** A bead id as the routes and bd take it. */
export const BEAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** What the action rules read about a bead. `live` comes from the terminal manager, never from a client. */
export type ActionFacts = {
  type: string;
  status: string;
  hasBranch: boolean;
  hasPr: boolean;
  live: boolean;
  /** Its manager chat has a live terminal: an epic's or a milestone's. */
  chat?: boolean;
  children: number;
  /** Beads that depend on this one (a `blocks` dependency on it). */
  dependents: number;
};

/** The messages of several places, so that a bead that is gone or closed reads the same in each. */
export const noBead = (id: string): string => `Bead ${id} was not found. It may be deleted, or the id is wrong.`;
/** For an id that is no id at all: it is not repeated. */
export const NO_SUCH_ID = 'No bead has this id.';
export const closedBead = (id: string): string => `Bead ${id} is closed. Reopen it if it has no branch, or file a new one.`;

export type Verdict = { ok: true } | { ok: false; reason: string };

/** A refused or failed bead action. The routes map `code` to a status: 404, 409 or 400. */
export class ActionError extends Error {
  code: 'not-found' | 'refused' | 'invalid';
  constructor(code: ActionError['code'], message: string) {
    super(message);
    this.name = 'ActionError';
    this.code = code;
  }
}

const no = (reason: string): Verdict => ({ ok: false, reason });
const OK: Verdict = { ok: true };

/** The reasons a branch, a PR or a live session block an action, in that order. `why` goes on after the branch or the PR. */
function workVerdict(f: ActionFacts, why: { branch: string; pr: string }): Verdict {
  if (f.hasBranch) return no(`It has a branch${why.branch}`);
  if (f.hasPr) return no(`It has a PR${why.pr}`);
  if (f.live) return no('Stop the session first.');
  if (f.chat) return no('Stop its manager chat first.');
  return OK;
}

/** `bd delete` cannot be undone: only a bead nothing points at goes. */
export function deleteVerdict(f: ActionFacts): Verdict {
  const work = workVerdict(f, { branch: ', so it cannot be deleted.', pr: ', so it cannot be deleted.' });
  if (!work.ok) return work;
  if (f.children > 0) {
    return no(`${f.children === 1 ? '1 bead is' : `${f.children} beads are`} under it. Move ${f.children === 1 ? 'it' : 'them'} to another epic first${f.children === 1 ? '' : ', closed ones too'}.`);
  }
  if (f.dependents > 0) return no(`${f.dependents === 1 ? '1 bead waits' : `${f.dependents} beads wait`} for it. Remove ${f.dependents === 1 ? 'that link' : 'those links'} first.`);
  return OK;
}

/** Close as won't do. A bead with a branch closes only when its PR merges (RFC 0003). */
export function closeVerdict(f: ActionFacts): Verdict {
  if (f.status === 'closed') return no('It is closed already.');
  return workVerdict(f, { branch: '. It closes when its PR merges.', pr: '. It closes when the PR merges.' });
}

/** A closed bead with a branch stays closed: as a rule its merge closed it. */
export function reopenVerdict(f: ActionFacts): Verdict {
  if (f.status !== 'closed') return no('It is not closed.');
  if (f.hasBranch) return no('It has a branch. File a new bead for more work.');
  return OK;
}

/** The facts for `b`, from every bead of one snapshot. */
export function actionFacts(beads: ReadonlyMap<string, ListedBead>, b: ListedBead, live: boolean, chat = false): ActionFacts {
  let children = 0;
  let dependents = 0;
  for (const o of beads.values()) {
    if (o.id === b.id) continue;
    if (o.parent === b.id || o.dependencies.some((d) => d.type === 'parent-child' && d.depends_on_id === b.id)) children++;
    else if (o.dependencies.some((d) => d.type === 'blocks' && d.depends_on_id === b.id)) dependents++;
  }
  return { type: b.issue_type, status: b.status, hasBranch: branchesOf(b.labels).length > 0, hasPr: prsOf(b.labels).length > 0, live, chat, children, dependents };
}

/** What the parent rule reads about a bead. */
export type ParentFacts = { type: string; status: string; parent?: string };

/**
 * Why `child` cannot go under `parent`, if it cannot. A milestone has no parent. A parent is open and no milestone. An
 * epic's is an epic; other work may also sit under work that is itself under an epic (skills/strand-work/filing.md). No
 * bead goes under itself or a bead below it: bd refuses only the first. A new bead has no id yet.
 */
export function parentProblem(get: (id: string) => ParentFacts | undefined, child: { id?: string; type: string }, parent: string): string | undefined {
  if (child.type === 'milestone') return 'A milestone cannot be in an epic.';
  const p = get(parent);
  if (!p) return noBead(parent);
  if (p.type === 'milestone') return `${parent} is a milestone. Choose an epic.`;
  if (child.type === 'epic' && p.type !== 'epic') return `${parent} is not an epic. Choose an epic.`;
  if (p.status === 'closed') return `${p.type === 'epic' ? 'Epic' : 'Bead'} ${parent} is closed. Reopen it, or choose another.`;
  const seen = new Set<string>();
  for (let at: string | undefined = parent; child.id !== undefined && at !== undefined && !seen.has(at); at = get(at)?.parent) {
    if (at === child.id) return parent === child.id ? 'A bead cannot be its own parent.' : `${parent} is under ${child.id}, so it cannot be its parent.`;
    seen.add(at);
  }
  return undefined;
}

/**
 * The link kinds, seen from the bead the edit is on: it `blocks` the target, it is `blocked-by` the target, it is
 * `related` to the target, or it was discovered from the target (that one is only removed). Parent and children
 * change through Edit.
 */
export const LINK_KINDS = ['blocks', 'blocked-by', 'related', 'discovered-from'] as const;
export type LinkKind = (typeof LINK_KINDS)[number];
export type LinkEdit = { action: 'add' | 'remove'; kind: LinkKind; target: string };

/** The first thing wrong with the shape of a link edit on bead `id`, or undefined. */
export function linkProblem(id: string, l: { action?: unknown; kind?: unknown; target?: unknown }): string | undefined {
  if (l.action !== 'add' && l.action !== 'remove') return 'Unknown action.';
  if (!LINK_KINDS.includes(l.kind as LinkKind)) return 'Unknown kind of link.';
  if (typeof l.target !== 'string' || !BEAD_ID.test(l.target)) return 'Enter a bead id.';
  if (l.target === id) return 'A bead cannot link to itself.';
  if (l.action === 'add' && l.kind === 'discovered-from') return 'This kind of link can only be removed.';
  return undefined;
}

export const COMMENT_MAX = 10_000;
export const REASON_MAX = 500;

export function commentProblem(text: unknown): string | undefined {
  if (typeof text !== 'string' || !text.trim()) return 'Write a comment.';
  if (text.length > COMMENT_MAX) return `A comment can be at most ${COMMENT_MAX} characters.`;
  return undefined;
}

export function closeReasonProblem(reason: unknown): string | undefined {
  if (typeof reason !== 'string' || !reason.trim()) return 'Say why it will not be done.';
  if (reason.length > REASON_MAX) return `A reason can be at most ${REASON_MAX} characters.`;
  return undefined;
}
