// Epics and milestones: close, delete, and which beads are in one. The cockpit and the TUI both write through here.
// Making one is `createBead`, editing one is `editBead` and reopening one is `reopenBead`, as for any bead.
import { createHash } from 'node:crypto';
import type { Ctx } from '../cli/ctx.ts';
import { PARENT_UPDATE_MAX, UPDATE_MAX, type ListedBead } from './bd.ts';
import { ActionError, BEAD_ID, actionFacts, closeVerdict, deleteVerdict, noBead, parentProblem } from './bead-rules.ts';
import { unbindBead } from './binding.ts';
import { membersOf } from './chats.ts';
import type { ContainerAction, ContainerKind, ContainerPlan } from './container-rules.ts';
import { isContainerType } from './facts.ts';
import { MILESTONE_TYPE, checkMilestone, milestoneLabel, milestoneLabelEdit, milestoneOf } from './milestones.ts';
import { releaseChat } from './release.ts';
import { managerSessions } from './sessions.ts';
import { loadSnapshot, parentFactsOf, parentOf, type Snapshot } from './snapshot.ts';

/** The live terminals of the epic or milestone: one of the bead itself, and one of its manager chat. */
export type ContainerLive = { session: boolean; chat: boolean };

/** Ask first, or ask again: `plan` is what the write would touch now. */
export class PlanError extends Error {
  plan: ContainerPlan;
  constructor(plan: ContainerPlan) {
    super(`Ask before you ${plan.action} ${plan.kind} ${plan.id}.`);
    this.name = 'PlanError';
    this.plan = plan;
  }
}

type WriteCtx = Pick<Ctx, 'beads' | 'config'>;

/** The epic or milestone, when the rules allow `action` on it now. */
function allowed(s: Snapshot, id: string, action: ContainerAction, live: ContainerLive): ListedBead {
  const b = s.beads.get(id);
  if (!b) throw new ActionError('not-found', noBead(id));
  if (!isContainerType(b.issue_type)) throw new ActionError('invalid', `${id} is not an epic or a milestone.`);
  const v = (action === 'close' ? closeVerdict : deleteVerdict)(actionFacts(s.beads, b, live.session, live.chat));
  if (!v.ok) throw new ActionError('refused', v.reason);
  return b;
}

/** Every bead with the milestone's label: closed ones, epics, and one that names a second milestone too. */
const labelled = (s: Snapshot, id: string): ListedBead[] =>
  [...s.beads.values()].filter((b) => b.labels.includes(milestoneLabel(id))).sort((a, b) => a.id.localeCompare(b.id));

/** The dependencies that keep bd from closing a bead while their target is open. */
const HOLDS = new Set(['blocks', 'conditional-blocks']);

const openBlockers = (s: Snapshot, b: ListedBead): ListedBead[] =>
  b.dependencies.flatMap((d) => (HOLDS.has(d.type) ? s.beads.get(d.depends_on_id) ?? [] : [])).filter((x) => x.status !== 'closed');

function planOf(trackerDir: string, s: Snapshot, b: ListedBead, action: ContainerAction): ContainerPlan {
  const touched = action === 'close' ? membersOf(s, b.id).filter((m) => m.status !== 'closed') : labelled(s, b.id);
  const named = (all: ListedBead[]) => all.map(({ id, title }) => ({ id, title }));
  const beads = named(touched);
  const blockers = action === 'close' ? named(openBlockers(s, b)) : [];
  const chat = managerSessions(trackerDir, b.id).some((e) => !e.endedAt && !e.released);
  // bd's `updated_at` stands for the story and the other fields of the epic or milestone itself.
  const state = [action, b.id, b.updated_at ?? '', b.title, b.status, chat, beads, blockers];
  const token = createHash('sha256').update(JSON.stringify(state)).digest('hex').slice(0, 16);
  return { id: b.id, kind: b.issue_type as ContainerKind, title: b.title, action, beads, blockers, chat, token };
}

/**
 * Close an epic or a milestone. The beads in it stay as they are. With open beads in it, an open bead that
 * blocks it, or a chat that may still run, it throws a PlanError until `token` is the one of the state it finds.
 */
export async function closeContainer(ctx: WriteCtx, id: string, o: { token?: string; live: ContainerLive }): Promise<{ unbound: number; failed: number }> {
  const s = await loadSnapshot(ctx.beads);
  const plan = planOf(ctx.config.trackerDir, s, allowed(s, id, 'close', o.live), 'close');
  const force = plan.beads.length > 0 || plan.blockers.length > 0;
  if ((o.token !== undefined || force || plan.chat) && o.token !== plan.token) throw new PlanError(plan);
  await ctx.beads.closeContainer(id, 'closed by the engineer', force);
  return unbindBead(ctx.config.trackerDir, id);
}

/**
 * Delete an epic or a milestone, never a bead in it. An epic with children is refused (`deleteVerdict`). A
 * milestone's beads lose its label first; when that stops half way the milestone is still there, and deleting it
 * again goes on with the rest. Without the token of the state it finds it throws a PlanError. The sessions of its
 * manager chat are released, so their transcripts are kept.
 */
export async function deleteContainer(
  ctx: WriteCtx & Pick<Ctx, 'env'>,
  id: string,
  o: { token?: string; live: ContainerLive },
): Promise<{ unbound: number; failed: number; unarchived: number }> {
  const s = await loadSnapshot(ctx.beads);
  const plan = planOf(ctx.config.trackerDir, s, allowed(s, id, 'delete', o.live), 'delete');
  if (o.token !== plan.token) throw new PlanError(plan);
  if (plan.beads.length > 0) {
    const ids = plan.beads.map((b) => b.id);
    const label = milestoneLabel(id);
    const why = await inChunks(ids, UPDATE_MAX, (some) => ctx.beads.updateMany(some, { removeLabels: [label] }));
    const now = await loadSnapshot(ctx.beads);
    const left = labelled(now, id).length;
    if (left > 0) {
      const out = ids.filter((x) => !now.beads.get(x)?.labels.includes(label)).length;
      throw new ActionError('refused', `Not deleted: ${left} bead${left === 1 ? ' is' : 's are'} still in it, ${out} of ${ids.length} taken out${why}. Delete it again to go on.`);
    }
    allowed(now, id, 'delete', o.live);
  }
  await ctx.beads.delete(id);
  const { failed: unarchived } = await releaseChat(ctx.config.trackerDir, id, { vcs: ctx.config.artefactsVcs, env: ctx.env });
  return { ...unbindBead(ctx.config.trackerDir, id), unarchived };
}

/** Run `write` on a few ids at a time. It stops at the first failure and gives the reason, for a message. */
async function inChunks(ids: readonly string[], size: number, write: (ids: string[]) => Promise<void>): Promise<string> {
  try {
    for (let i = 0; i < ids.length; i += size) await write(ids.slice(i, i + size));
    return '';
  } catch (e) {
    return ` (${e instanceof Error ? e.message.split(/\r?\n/)[0] : String(e)})`;
  }
}

/** Where a bead is now, for one kind: its parent, or its milestone. */
const placeOf = (kind: ContainerKind, b: ListedBead): string | null => (kind === 'epic' ? parentOf(b) : milestoneOf(b.labels)) ?? null;

/**
 * Put beads in an epic (its children) or a milestone, or take them out of theirs (`into` null). A bead has one parent
 * and one milestone, so this also moves it; its id stays. Closed beads move too. `from` says where the caller saw each
 * bead: one that is somewhere else by now refuses the whole call, so a move made elsewhere is not undone. Beads
 * already there are left alone. The result is read back, since bd goes on after a bead it could not change.
 */
export async function placeBeads(
  ctx: Pick<Ctx, 'beads'>,
  kind: ContainerKind,
  i: { ids: unknown; into: unknown; from?: unknown },
): Promise<{ changed: number }> {
  if (!Array.isArray(i.ids) || i.ids.length === 0) throw new ActionError('invalid', 'Choose at least one bead.');
  const ids = [...new Set(i.ids as unknown[])];
  for (const id of ids) if (typeof id !== 'string' || !BEAD_ID.test(id)) throw new ActionError('invalid', `${String(id)} is not a bead id.`);
  if (i.from !== undefined && (typeof i.from !== 'object' || i.from === null || Array.isArray(i.from))) throw new ActionError('invalid', 'The place the beads come from must be text.');
  const from = new Map(Object.entries((i.from ?? {}) as Record<string, unknown>));
  const rows = await ctx.beads.listAll();
  const byId = new Map(rows.map((b) => [b.id, b]));
  const into = i.into === null ? null : kind === 'milestone' ? checkMilestone(rows, i.into) : checkEpic(byId, i.into);
  const parents = parentFactsOf(rows);

  const move: ListedBead[] = [];
  for (const id of ids as string[]) {
    const b = byId.get(id);
    if (!b) throw new ActionError('not-found', noBead(id));
    if (b.issue_type === MILESTONE_TYPE) throw new ActionError('invalid', `A milestone cannot be in ${kind === 'epic' ? 'an epic' : 'a milestone'}.`);
    const at = placeOf(kind, b);
    // A label of a milestone that is gone is no place, as the views have it.
    const seen = kind === 'milestone' && at !== null && byId.get(at)?.issue_type !== MILESTONE_TYPE ? null : at;
    if (from.has(id) && from.get(id) !== seen) throw new ActionError('refused', `${id} is in ${seen ?? `no ${kind}`} now. Nothing was changed.`);
    if (kind === 'milestone') {
      const e = milestoneLabelEdit(b.labels, into);
      if (e.addLabels.length || e.removeLabels.length) move.push(b);
    } else if (at !== into) {
      const bad = into === null ? undefined : parentProblem(parents, { id, type: b.issue_type }, into);
      if (bad) throw new ActionError('invalid', bad);
      move.push(b);
    }
  }
  if (move.length === 0) return { changed: 0 };

  // One change fits all of them: taking off a label a bead does not have does nothing.
  const old = [...new Set(move.flatMap((b) => milestoneLabelEdit(b.labels, into).removeLabels))];
  const change = kind === 'epic' ? { parent: into ?? '' } : { removeLabels: old, addLabels: into === null ? [] : [milestoneLabel(into)] };
  const why = await inChunks(move.map((b) => b.id), kind === 'epic' ? PARENT_UPDATE_MAX : UPDATE_MAX, (some) => ctx.beads.updateMany(some, change));
  const after = new Map((await ctx.beads.listAll()).map((b) => [b.id, b]));
  const left = move.filter((b) => {
    const now = after.get(b.id);
    return !now || placeOf(kind, now) !== into;
  });
  if (left.length > 0) {
    const names = left.slice(0, 5).map((b) => b.id).join(', ');
    throw new ActionError('refused', `${move.length - left.length} of ${move.length} beads moved. Not moved: ${names}${left.length > 5 ? ` and ${left.length - 5} more` : ''}${why}. Do it again to go on.`);
  }
  return { changed: move.length };
}

/** Throw unless `id` names an open epic. */
function checkEpic(byId: ReadonlyMap<string, ListedBead>, id: unknown): string {
  if (typeof id !== 'string' || !BEAD_ID.test(id)) throw new ActionError('invalid', `${String(id)} is not a bead id.`);
  const e = byId.get(id);
  if (e?.issue_type !== 'epic') throw new ActionError('invalid', `${id} is not an epic. Choose an epic.`);
  if (e.status === 'closed') throw new ActionError('invalid', `Epic ${id} is closed. Reopen it, or choose another.`);
  return id;
}
