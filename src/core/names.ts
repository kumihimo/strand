// The names a person reads for values that are stored, and the few rules for putting a text together. Pure, with no Node
// imports: the cockpit, the text UI and the command line use the same ones. A value that is not known shows as it is.

const TYPE_NAMES: Readonly<Record<string, string>> = {
  feature: 'Feature', bug: 'Bug', task: 'Task', chore: 'Chore', spike: 'Spike',
  'supplier-spec': 'Supplier spec', 'security-review': 'Security review', 'eula-review': 'EULA review', dpia: 'DPIA', deck: 'Deck', rfc: 'RFC',
  decision: 'Decision', incident: 'Incident', retro: 'Retro', epic: 'Epic', milestone: 'Milestone',
};

const FORMAT_NAMES: Readonly<Record<string, string>> = { checklist: 'Checklist', gwt: 'Given, when, then', ears: 'EARS', repro: 'Steps to reproduce', document: 'Document', brief: 'Brief' };

const STATUS_NAMES: Readonly<Record<string, string>> = { open: 'Open', in_progress: 'In progress', blocked: 'Blocked', deferred: 'Deferred', closed: 'Closed' };

const nameIn = (names: Readonly<Record<string, string>>) => (v: string): string => (Object.hasOwn(names, v) ? names[v]! : v);

/** A bead's type. */
export const typeName = nameIn(TYPE_NAMES);
/** The format of a spec (`src/core/spec.ts`). */
export const formatName = nameIn(FORMAT_NAMES);

/** A bead's status in Beads. */
export const statusName = nameIn(STATUS_NAMES);

const ARTEFACT_NAMES: Readonly<Record<string, string>> = { html: 'HTML', image: 'Image', video: 'Video', pdf: 'PDF', svg: 'SVG', transcript: 'Transcript', other: 'File' };
export const artefactName = nameIn(ARTEFACT_NAMES);

const MODE_NAMES: Readonly<Record<string, string>> = { work: 'Work', specify: 'Specify', resume: 'Resumed', start: 'New chat' };
/** What a session was started for. */
export const modeName = nameIn(MODE_NAMES);

/** Words that stay as they are typed: a command, a path, a file name or a bead id. */
const AS_TYPED = /^(?:(?:bd|but|claude|gh|git|node|npm|spawn|strand)\b|\S*[\\/._-]\S)/;

/** `text` with a capital and a full stop. For a reason that comes from another program or from a check of one value. No text stays none. */
export const sentence = (text: string): string =>
  text === '' ? '' : `${AS_TYPED.test(text) ? text : `${text.charAt(0).toUpperCase()}${text.slice(1)}`}${/[.!?…]$/.test(text) ? '' : '.'}`;

/** `1 bead`, `2 beads`. */
export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
