// What the cockpit and the TUI both ask before an epic or a milestone is closed or deleted. Pure, with no Node
// imports: the UI and the TUI take the question from here, so both say the same. The writes are in `containers.ts`.

export type ContainerKind = 'epic' | 'milestone';
export type ContainerAction = 'close' | 'delete';

/** A bead the question names. */
export type Named = { id: string; title: string };

/**
 * What closing or deleting would touch, as one `bd list` had it. `token` stands for exactly this state: the write is
 * done only with the token of the state it finds, so what the engineer agreed to is what happens.
 */
export type ContainerPlan = {
  id: string;
  kind: ContainerKind;
  title: string;
  action: ContainerAction;
  /** Close: the open beads in it, sub-epics and what is under them too. Delete: every bead that loses its milestone. */
  beads: Named[];
  /** Close: the open beads that block it. */
  blockers: Named[];
  /** A session of its manager chat has no end on record and no terminal here: it may run in another terminal. */
  chat: boolean;
  token: string;
};

/** The most beads a question names; the rest are counted. */
export const NAMED_MAX = 10;

export type ContainerQuestion = { title: string; text: string; beads: string[]; yes: string; destructive: boolean };

const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;

/** The question for a plan. `again`: the engineer had answered, and what it would touch has changed since. */
export function containerQuestion(p: ContainerPlan, again = false): ContainerQuestion {
  const n = p.beads.length;
  const text: string[] = again ? ['This changed since you were asked.'] : [];
  if (p.action === 'close') {
    if (n) text.push(`${count(n, 'bead')} in it ${n === 1 ? 'is' : 'are'} still open. Closing it does not close or change ${n === 1 ? 'that bead' : 'them'}.`);
    const b = p.blockers.length;
    if (b) text.push(`It is still blocked by ${count(b, 'open bead')}: ${p.blockers.slice(0, NAMED_MAX).map((x) => `${x.id} ${x.title}`).join(', ')}${b > NAMED_MAX ? ` and ${b - NAMED_MAX} more` : ''}.`);
  } else {
    if (n) text.push(`${count(n, 'bead')} will be in no milestone. ${n === 1 ? 'It is' : 'They are'} not deleted.`);
    text.push('This cannot be undone.');
  }
  if (p.chat) text.push('Its manager chat may still run in another terminal. It is not stopped.');
  const beads = p.beads.slice(0, NAMED_MAX).map((b) => `${b.id} ${b.title}`);
  if (n > NAMED_MAX) beads.push(`and ${n - NAMED_MAX} more`);
  return { title: `${p.action === 'close' ? 'Close' : 'Delete'} ${p.kind} ${p.id} ${p.title}?`, text: text.join(' '), beads, yes: `${p.action === 'close' ? 'Close' : 'Delete'} ${p.kind}`, destructive: p.action === 'delete' };
}
