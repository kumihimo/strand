import type { BeadStart } from '../../../src/cockpit/model.ts';

/** What the hover over a bead says, part by part. */
export type HoverText = { title?: string; story: string; epic?: string };

export const NO_STORY = 'No story written yet.';
/** There is one, but only a comment or a picture, say. */
export const NO_TEXT = 'The story has no text to show here.';

/** `named`: with the bead's own title, for a place that shows only its id or cuts the title. Nothing for a bead the page does not know yet. */
export function hoverText(starts: ReadonlyMap<string, BeadStart>, id: string, named = false): HoverText | undefined {
  const bead = starts.get(id);
  if (!bead) return undefined;
  const epic = bead.epic === undefined ? undefined : starts.get(bead.epic)?.title;
  return { ...(named ? { title: bead.title } : {}), story: bead.story === undefined ? NO_STORY : bead.story || NO_TEXT, ...(epic === undefined ? {} : { epic }) };
}

/** Keys that move the focus from one bead to the next. Focus that comes any other way, such as from a dialog that closed, opens no hover. */
export const movesFocus = (key: string): boolean => /^(?:Tab|Arrow(?:Up|Down|Left|Right)|Home|End)$/.test(key);
