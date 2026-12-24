// Classes for shadcn's parts that are used in more than one place. The copies in components/ui stay as the CLI writes them.

/**
 * The button of a question that ends or deletes something. shadcn's own is red text on a light red, under the 4.5 to 1
 * that text needs. This is the look of our solid red badge. Important, because the button of an alert dialog puts these
 * classes beside its own and does not merge them.
 */
export const DANGER = 'bg-destructive! text-background! hover:bg-destructive/90!';

/** A dialog's edge is a shadow, which Windows' contrast themes drop. There it gets a border. */
export const FORCED_EDGE = 'forced-colors:border';

/** A form longer than its dialog or sheet: the body scrolls, and what is before and after it (title, buttons) stays. */
export const LONG_FORM = 'flex min-h-0 flex-1 flex-col';
export const LONG_FORM_BODY = 'relative -mx-4 min-h-0 flex-1 overflow-auto pr-1.5 pb-1 pl-4 scrollbar-gutter-stable';

/** The status cell of a bead table, its widest: in a narrow table (DataTable) the pill may wrap, so the columns after it stay in view. */
export const PILL_WRAPS = '@max-[900px]:whitespace-normal @max-[900px]:[&_[data-slot=badge]]:h-auto @max-[900px]:[&_[data-slot=badge]]:whitespace-normal';

/** The title in a bead table. It takes the room the other columns leave. A word longer than that breaks, so it cannot push them out of view. */
export const TITLE_GIVES = 'min-w-14 wrap-anywhere';

/** A tab of the drawer. Windows' contrast themes drop the line under the one in use, so there it has a thick border. */
export const TAB = 'h-8 flex-none px-1.5 text-xs forced-colors:data-active:border-3 forced-colors:data-active:border-[Highlight]';

/** The chosen one of a toggle group is grey with bold text. Windows' contrast themes drop the grey, so there it has a thick border. */
export const CHOSEN = 'data-[state=on]:bg-secondary data-[state=on]:font-semibold data-[state=on]:text-secondary-foreground forced-colors:data-[state=on]:border-3 forced-colors:data-[state=on]:border-[Highlight]';
/** One choice of a toggle group in a bar, as tall as the buttons beside it. In a form it has the height of a field, with only `CHOSEN`. */
export const CHOICE = `h-6 px-2 text-xs ${CHOSEN}`;

/** The place shown in a list of links made of `SidebarMenuButton`. Windows' contrast themes drop its grey, so there it has a thick border. */
export const PLACE = 'h-8 w-auto forced-colors:data-[active=true]:border-3 forced-colors:data-[active=true]:border-[Highlight]';

/** A choice of shadcn's `select`, whose list also needs `FORCED_EDGE`. Its hidden outline shows on every choice in Windows' contrast themes: there only the one with the focus has it, inside. */
export const OPTION = 'forced-colors:not-focus:outline-none forced-colors:focus:-outline-offset-2';

/**
 * On shadcn's scroll area, with a `max-h-*`: a short list or text whose lines wrap, in a box of its own. Its bar lies over
 * the content, so that needs 10 px on its right. Not for what cuts a long line (`truncate`): the scroll area gives its
 * content the width it asks for. With ticks in it the content is `relative`, else their hidden fields lengthen the form
 * around it. Everything else scrolls by itself, with the same bar (index.css, ADR 0055).
 */
export const SCROLL_LIST = 'flex min-w-0 flex-col';

/** On shadcn's `switch`. Windows' contrast themes drop the fill of its track and its thumb, which say on or off. */
export const SWITCH = 'forced-colors:border-[ButtonText] forced-colors:data-checked:bg-[Highlight] forced-colors:[&_[data-slot=switch-thumb]]:bg-[ButtonText] forced-colors:data-checked:[&_[data-slot=switch-thumb]]:bg-[HighlightText]';
