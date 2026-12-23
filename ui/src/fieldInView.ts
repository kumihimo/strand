import type { FocusEvent } from 'react';

/** Scroll what scrolls around a field so that it is in view, with its label and error where there is room. */
function show(el: Element): void {
  el.closest('[data-slot="field"]')?.scrollIntoView({ block: 'nearest' });
  el.scrollIntoView({ block: 'nearest' });
}

/**
 * For `onFocus` of what scrolls in a dialog or a sheet. The browser shows the field that Tab goes to, but not the one
 * Radix goes to from the last button to the first field and back. Not for a press: what is pressed is in view, and must
 * not move under the pointer.
 */
export function showFocused(e: FocusEvent<HTMLElement>): void {
  if (e.currentTarget.contains(e.target) && !e.target.matches(':active')) show(e.target);
}

/** Focus a field whose text is wrong, once its error is on the page: both are in view. */
export function focusField(id: string): void {
  requestAnimationFrame(() => {
    const el = document.getElementById(id);
    el?.focus({ preventScroll: true });
    if (el) show(el);
  });
}
