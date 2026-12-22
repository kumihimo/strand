/** Stop can take this long to end a session. */
const WAIT_MS = 20_000;
/** After focus has landed, a refresh may still replace the control. */
const SETTLE_MS = 2_000;

let stop: (() => void) | undefined;

/**
 * Call it as a button is pressed that is about to be disabled or taken away. Once focus is lost with it, focus goes back
 * to the button if it can be pressed again, else to what `next` finds, which is asked until there is something. It
 * never takes focus from anything that has it, a terminal included, and ends at the next key or press.
 */
export function keepFocus(pressed: HTMLElement, next: () => HTMLElement | null | undefined): void {
  stop?.();
  let end = Date.now() + WAIT_MS;
  let ours: Element | null = pressed;
  const done = () => {
    clearInterval(timer);
    for (const e of ['keydown', 'pointerdown', 'focusin']) document.removeEventListener(e, moved, true);
    stop = undefined;
  };
  const moved = (e: Event) => {
    if (e.type === 'focusin' ? e.target !== ours : !(e instanceof KeyboardEvent && e.repeat)) done();
  };
  const timer = setInterval(() => {
    if (Date.now() > end) return done();
    const a = document.activeElement;
    if (a && a !== document.body && !a.matches(':disabled')) return;
    const to = pressed.isConnected && !pressed.matches(':disabled') ? pressed : next();
    if (!to) return;
    ours = to;
    to.focus();
    end = Math.min(end, Date.now() + SETTLE_MS);
  }, 100);
  for (const e of ['keydown', 'pointerdown', 'focusin']) document.addEventListener(e, moved, true);
  stop = done;
}
