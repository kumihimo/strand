import { useEffect } from 'react';
import { nextPane, type Pane } from './lib/drawer.ts';

const PANES: Record<Pane, string> = { page: '.pagecol > main', drawer: '.pagecol > .detail', chat: '.chatpane' };
const names = Object.keys(PANES) as Pane[];
/** The edge of a pane counts as the pane. */
const paneOf = (el: Element): Pane | undefined => (el.closest('[data-edge="drawer"]') ? 'drawer' : el.closest('[data-edge^="chat"]') ? 'chat' : names.find((n) => el.closest(PANES[n])));

/**
 * F6 and Shift+F6 move focus between the page, the bead drawer and the chat, to where focus last was in each. In a
 * terminal F6 belongs to the program: Ctrl+Shift+F6 leaves it first. A dialog or a menu keeps focus.
 */
export function usePanes(): void {
  useEffect(() => {
    const last = new Map<Pane, HTMLElement>();
    const onFocus = (e: FocusEvent) => {
      const el = e.target;
      const pane = el instanceof HTMLElement ? paneOf(el) : undefined;
      // Not a terminal: F6 would go in and not come out. Not the edge: it is beside the pane, not in it.
      if (pane && !(el as HTMLElement).closest('.xterm, .paneedge')) last.set(pane, el as HTMLElement);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'F6' || e.ctrlKey || e.altKey || e.metaKey || e.defaultPrevented) return;
      const from = e.target instanceof Element ? e.target : document.body;
      if (from.closest('.xterm') || document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"]')) return;
      e.preventDefault();
      const to = nextPane(names.filter((n) => document.querySelector(PANES[n])), paneOf(from), e.shiftKey);
      const root = document.querySelector<HTMLElement>(PANES[to]);
      const was = last.get(to);
      // preventScroll: the page keeps its place.
      if (was && root?.contains(was)) was.focus({ preventScroll: to === 'page' });
      if (!root?.contains(document.activeElement)) root?.focus({ preventScroll: true });
    };
    document.addEventListener('focusin', onFocus);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('focusin', onFocus);
      document.removeEventListener('keydown', onKey);
    };
  }, []);
}
