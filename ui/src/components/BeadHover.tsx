import { createContext, useContext, useEffect, useRef, useState, type FocusEvent, type PointerEvent, type ReactElement, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import type { BeadStart } from '../../../src/cockpit/model.ts';
import { hoverText, movesFocus, type HoverText } from '../lib/hover.ts';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.tsx';

/** Longer than a control's tooltip: the pointer crosses many beads on its way. */
const DELAY_MS = 500;
/** This soon after one bead's hover, the next one's opens at once. */
const NEXT_MS = 300;
/** Focus scrolls the bead into view, and that scroll does not close the hover it has just opened. */
const SETTLE_MS = 300;
/** Radix sends this as a tooltip opens, and every other one closes. */
const ONE_OPENS = 'tooltip.open';

type Starts = RefObject<ReadonlyMap<string, BeadStart>>;
// A ref, so new texts draw nothing: a hover reads them as it opens.
const StartsContext = createContext<Starts>({ current: new Map() });

/** Shared by all, since only one hover shows at a time. `leftAt`: when the pointer last left an open one. */
let leftAt = 0;
let focusMoves = false;

/** Around the whole app: the texts, and which key moved the focus. */
export function BeadHovers({ starts, children }: { starts: Starts; children: ReactNode }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      focusMoves = movesFocus(e.key);
      // The focus moves in this same task.
      setTimeout(() => (focusMoves = false), 0);
    };
    addEventListener('keydown', onKey, true);
    return () => removeEventListener('keydown', onKey, true);
  }, []);
  return <StartsContext value={starts}>{children}</StartsContext>;
}

/** A menu or a list of filters is open that leaves the page live, and the bead is not in it. */
const menuOpen = (trigger: HTMLElement): boolean =>
  [...document.querySelectorAll('[data-radix-popper-content-wrapper] > [data-state="open"]:is([role="menu"], [role="dialog"])')].some((m) => !m.contains(trigger));

/** The pointer is on a part that opens nothing, or a press or Escape has closed the hover until the pointer leaves. */
const NOTHING = Symbol();
const DONE = Symbol();

/**
 * The hover over a bead: the start of its story and the title of its epic. Everything that shows a bead has it around it,
 * and `test/bead-hover.test.ts` checks that. It is shadcn's tooltip, with timing of its own: a part inside with
 * `data-hover-text` shows that text instead, and one with a tooltip or a `title` of its own shows only that, so there
 * are never two. `named`: say the bead's title too, where only its id shows or the title is cut.
 */
export function BeadHover({ id, named, children }: { id: string; named?: boolean; children: ReactElement }) {
  const starts = useContext(StartsContext);
  const [shown, setShown] = useState<HoverText | string>();
  const trigger = useRef<HTMLElement>(undefined);
  const over = useRef<string | symbol>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const settled = useRef(0);
  /** What has the focus that opened it: the trigger or a control inside it. None when the pointer opened it. */
  const byFocus = useRef<HTMLElement>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const open = (el: HTMLElement, text?: string, focus?: HTMLElement) => {
    const next = text ?? hoverText(starts.current, id, named);
    if (!next) return;
    // An open menu takes the first Escape, and what is under it is not being read.
    if (menuOpen(el)) return void (over.current = undefined);
    byFocus.current = focus;
    trigger.current = el;
    if (!shown) document.dispatchEvent(new CustomEvent(ONE_OPENS));
    setShown(next);
  };
  const close = () => {
    clearTimeout(timer.current);
    setShown(undefined);
  };
  const closeFor = (why: typeof DONE | undefined) => {
    over.current = why;
    close();
  };

  /** Closed on purpose: the pointer opens it again once it has left, if it is there at all. */
  const dismiss = () => closeFor(over.current === undefined ? undefined : DONE);

  // Radix opens on the first move over the trigger and knows nothing of parts inside it, so its own handlers are off.
  const onPointerMove = (e: PointerEvent<HTMLElement>) => {
    e.preventDefault();
    if (e.pointerType === 'touch' || over.current === DONE) return;
    const el = e.currentTarget;
    const part = (e.target as Element).closest<HTMLElement>('[data-hover-text], [title], [data-slot="tooltip-trigger"]');
    const inner = part && part !== el && el.contains(part) ? part : undefined;
    const on = e.buttons ? NOTHING : inner ? (inner.dataset.hoverText ?? NOTHING) : id;
    if (on === over.current) return;
    over.current = on;
    if (on === NOTHING) return close();
    clearTimeout(timer.current);
    const show = () => open(el, inner?.dataset.hoverText);
    if (shown || Date.now() - leftAt < NEXT_MS) show();
    else timer.current = setTimeout(show, DELAY_MS);
  };
  const onPointerLeave = (e: PointerEvent<HTMLElement>) => {
    e.preventDefault();
    clearTimeout(timer.current);
    // The tree moves a focused bead into view, away from a pointer that rests on it.
    if (shown && byFocus.current) return void (over.current = undefined);
    if (shown) leftAt = Date.now();
    closeFor(undefined);
  };
  const onFocus = (e: FocusEvent<HTMLElement>) => {
    e.preventDefault();
    if (!focusMoves) return;
    settled.current = Date.now() + SETTLE_MS;
    open(e.currentTarget, undefined, e.target);
  };

  useEffect(() => {
    if (!shown) return;
    // Radix describes the trigger. In a row or a label the focus is on a control inside it, which is what is read out.
    const control = byFocus.current;
    const tip = trigger.current!.getAttribute('aria-describedby');
    const describes = control && control !== trigger.current && tip && !control.hasAttribute('aria-describedby');
    if (describes) control.setAttribute('aria-describedby', tip);
    const inDialog = trigger.current!.closest('[role="dialog"]') !== null;
    // One Escape closes a dialog (the placement guide), so there it is not used up here. This is before Radix hears it.
    const onKey = (e: KeyboardEvent) => void (inDialog && e.key === 'Escape' && flushSync(() => setShown(undefined)));
    // A dialog or a menu has opened over the page, or the focus went on.
    const onFocusIn = (e: Event) => void (e.target instanceof Node && !trigger.current!.contains(e.target) && setShown(undefined));
    addEventListener('keydown', onKey, true);
    addEventListener('focusin', onFocusIn, true);
    return () => {
      if (describes) control.removeAttribute('aria-describedby');
      removeEventListener('keydown', onKey, true);
      removeEventListener('focusin', onFocusIn, true);
    };
  }, [shown]);

  return (
    <Tooltip
      disableHoverableContent
      open={shown !== undefined}
      // Radix closes it for a scroll and for another tooltip. After those the pointer can open it again.
      onOpenChange={(o) => !o && Date.now() >= settled.current && closeFor(over.current === DONE ? DONE : undefined)}
    >
      <TooltipTrigger
        asChild
        data-bead-hover={id}
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
        onPointerDown={() => closeFor(DONE)}
        // Enter and Space press too.
        onClick={dismiss}
        // Not every wheel scrolls: with Ctrl it zooms the tree, whose library lets no wheel through to a plain onWheel.
        onWheelCapture={() => closeFor(undefined)}
        onFocus={onFocus}
        onBlur={close}
      >
        {children}
      </TooltipTrigger>
      {shown !== undefined && (
        <TooltipContent
          // No animation: with one the last hover is still there as the next one opens.
          style={{ animation: 'none' }}
          className="beadhover pointer-events-none! block wrap-anywhere forced-colors:border"
          collisionPadding={8}
          // The tree brings a bead with the focus into view, which moves it under its hover.
          updatePositionStrategy="always"
          onEscapeKeyDown={dismiss}
        >
          {typeof shown === 'string' ? (
            shown
          ) : (
            <>
              {shown.title && <p dir="auto" className="mb-0.5 font-semibold">{shown.title}</p>}
              <p dir="auto">{shown.story}</p>
              {shown.epic && <p className="mt-1">Epic: <bdi className="font-medium">{shown.epic}</bdi></p>}
            </>
          )}
        </TooltipContent>
      )}
    </Tooltip>
  );
}
