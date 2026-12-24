// The colour of an epic: a choice kept with it as one `colour:<name>` label, else automatic (from its id, in
// ui/src/lib/lanes.ts). Pure, with no Node imports: the cockpit UI and the TUI use it.

/** The names a label may hold, in the order of the `--epic-<n>` tokens (ui/src/index.css). Add at the end: the place is what automatic picks. */
export const EPIC_COLOURS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'] as const;
export type EpicColour = (typeof EPIC_COLOURS)[number];

/** What drawing an epic's colour and saying its name takes. A bead's own parent epic, or an epic itself. */
export type EpicRef = { id: string; title: string; /** The chosen colour; none is automatic. */ colour?: EpicColour };

const PREFIX = 'colour:';

export const isEpicColour = (v: unknown): v is EpicColour => (EPIC_COLOURS as readonly unknown[]).includes(v);

/** The colour the labels name. Anyone can write a label: an unknown name, or two different ones, is no choice. */
export function colourOf(labels: readonly string[]): EpicColour | undefined {
  const names = new Set(labels.filter((l) => l.startsWith(PREFIX)).map((l) => l.slice(PREFIX.length)));
  const [name] = names;
  return names.size === 1 && isEpicColour(name) ? name : undefined;
}

/** The label changes that give an epic with `labels` this colour; an empty one is automatic. */
export function colourEdit(labels: readonly string[], colour: EpicColour | ''): { removeLabels: string[]; addLabels: string[] } {
  const want = colour ? [`${PREFIX}${colour}`] : [];
  const have = labels.filter((l) => l.startsWith(PREFIX));
  return { removeLabels: have.filter((l) => !want.includes(l)), addLabels: want.filter((l) => !have.includes(l)) };
}

/** What is wrong with a colour in a form, if anything. Empty is automatic. */
export const colourProblem = (v: unknown): string | undefined => (v === undefined || v === '' || isEpicColour(v) ? undefined : `${String(v)} is not a colour of an epic. Choose one of ${EPIC_COLOURS.join(', ')}.`);

/** Why a bead of this type cannot have a colour. */
export const ONLY_EPIC = 'Only an epic has a colour.';

/** A colour in the words of the forms: `Red`, or `Automatic` for an empty one. */
export const colourName = (c: string): string => (c ? c[0]!.toUpperCase() + c.slice(1) : 'Automatic');
