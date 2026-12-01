import type { Ctx } from '../cli/ctx.ts';
import { BdError, type ListedBead } from './bd.ts';
import { ActionError, linkProblem, type LinkKind } from './bead-rules.ts';
import { loadSnapshot } from './snapshot.ts';

type LinkCtx = Pick<Ctx, 'beads'>;
type Link = { kind: LinkKind; target: string };

/** bd's own refusals of a link (a cycle, another kind of link on the pair). Any other bd failure is not the engineer's doing. */
const BD_REFUSAL = /cycle|already exists|self-dependency|no issue found/i;

const RELATED = new Set(['related', 'relates-to']);

/** A dependency row: `from` depends on `to`. */
type Row = { from: string; to: string };

/** The rows that make up the link `kind` between `id` and `target`. Related links may have a row each way. */
function rowsOf(beads: ReadonlyMap<string, ListedBead>, id: string, { kind, target }: Link): Row[] {
  const on = (from: string, to: string, match: (type: string) => boolean): Row[] =>
    (beads.get(from)?.dependencies ?? []).some((d) => d.depends_on_id === to && match(d.type)) ? [{ from, to }] : [];
  switch (kind) {
    case 'blocks':
      return on(target, id, (t) => t === 'blocks');
    case 'blocked-by':
      return on(id, target, (t) => t === 'blocks');
    case 'related':
      return [...on(id, target, (t) => RELATED.has(t)), ...on(target, id, (t) => RELATED.has(t))];
    case 'discovered-from':
      return on(id, target, (t) => t === 'discovered-from');
  }
}

/** One snapshot with both beads checked: the bead itself must exist (404), the target too (400). */
async function load(ctx: LinkCtx, id: string, action: 'add' | 'remove', link: Link): Promise<ReadonlyMap<string, ListedBead>> {
  const bad = linkProblem(id, { action, ...link });
  if (bad) throw new ActionError('invalid', bad);
  const { beads } = await loadSnapshot(ctx.beads);
  if (!beads.has(id)) throw new ActionError('not-found', `bead ${id} not found`);
  if (!beads.has(link.target)) throw new ActionError('invalid', `bead ${link.target} not found`);
  return beads;
}

/** bd refused the link: its own one-line reason, as a bad request. */
function refusedByBd(e: unknown): never {
  if (e instanceof BdError && BD_REFUSAL.test(e.stderr)) {
    // bd can print a warning before its error line: the reason is the line that says Error.
    const line = e.stderr.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith('Error'));
    throw new ActionError('invalid', line ?? e.firstStderrLine);
  }
  throw e;
}

/** Add a link from bead `id`. A link that is there already writes nothing. bd checks for cycles. */
export async function addLink(ctx: LinkCtx, id: string, link: Link): Promise<void> {
  const beads = await load(ctx, id, 'add', link);
  if (rowsOf(beads, id, link).length > 0) return;
  const write =
    link.kind === 'blocks' ? ctx.beads.addDep(link.target, id)
    : link.kind === 'blocked-by' ? ctx.beads.addDep(id, link.target)
    : ctx.beads.relate(id, link.target);
  await write.catch(refusedByBd);
}

/**
 * Remove a link of bead `id`. bd's `dep remove` drops whatever dependency the pair has in that direction, so only
 * a row of the kind asked for is removed, and a link that is not there is refused.
 */
export async function removeLink(ctx: LinkCtx, id: string, link: Link): Promise<void> {
  const beads = await load(ctx, id, 'remove', link);
  const rows = rowsOf(beads, id, link);
  if (rows.length === 0) throw new ActionError('refused', 'No such link.');
  for (const r of rows) await ctx.beads.removeDep(r.from, r.to);
}
