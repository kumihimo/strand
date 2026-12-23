/** How long a scroll bar stays strong after the last step of a scroll. */
const REST_MS = 800;

/**
 * Marks what scrolls with `data-scrolling` while it moves, so its bar shows (index.css). CSS knows the pointer, not a
 * scroll: this is for the keyboard and for what a script brings into view. The mark is on the scroller alone, so only
 * its bar is drawn again. Scrolls do not bubble, and are heard on their way down.
 */
export function markScrolling(doc: Document): void {
  const rest = new WeakMap<Element, ReturnType<typeof setTimeout>>();
  doc.addEventListener(
    'scroll',
    (e) => {
      const el = e.target;
      if (!(el instanceof Element)) return;
      clearTimeout(rest.get(el));
      el.toggleAttribute('data-scrolling', true);
      rest.set(el, setTimeout(() => el.removeAttribute('data-scrolling'), REST_MS));
    },
    { capture: true, passive: true },
  );
}
