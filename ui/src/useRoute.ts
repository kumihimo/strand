import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { ask, asking } from './components/Ask.tsx';
import { LEAVE_DRAFT, beadHref, leavesDraft, leavesPage, parseRoute, routeHref, viewHref, type Route } from './lib/route.ts';

/** The route on screen, for the links of any component: they keep the page or the open bead. App provides it. */
export const RouteContext = createContext<Route>({ view: 'board' });
export const useCurrentRoute = (): Route => useContext(RouteContext);

/* Moves made by code, not by a link. Each adds a history entry, as a link does, so Back undoes it. */

/** Show a bead in the drawer of the page on screen. Every place that opens a bead does this or links to `beadHref`. */
export function openBead(id: string): void {
  location.hash = beadHref(parseRoute(location.hash), id);
}

export function closeBead(): void {
  location.hash = beadHref(parseRoute(location.hash), undefined);
}

/** Beads deleted from this window. sessionStorage, so a reload, which keeps the history, keeps them too. */
const GONE_KEY = 'strand.deleted';
const gone = new Set<string>(readGone());

function readGone(): string[] {
  try {
    const v: unknown = JSON.parse(sessionStorage.getItem(GONE_KEY) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export const isDeleted = (id: string): boolean => gone.has(id);

/** The bead no longer exists: the drawer closes, and no history entry opens it again. */
export function dropBead(id: string): void {
  gone.add(id);
  try {
    sessionStorage.setItem(GONE_KEY, JSON.stringify([...gone]));
  } catch {
    // Known until the next reload.
  }
  const now = parseRoute(location.hash);
  if (now.beadId === id) location.replace(beadHref(now, undefined));
}

export function goToView(view: Route['view']): void {
  location.hash = viewHref(parseRoute(location.hash), view);
}

/** The route of the address. One that names a deleted bead loses it, here and in the history. */
function readRoute(): Route {
  const r = parseRoute(location.hash);
  if (r.beadId === undefined || !gone.has(r.beadId)) return r;
  const rest = { ...r, beadId: undefined };
  // replaceState fires no event: the caller uses the route it gets.
  history.replaceState(null, '', routeHref(rest));
  return rest;
}

/** Where unsaved text is: in the bead of the drawer, or in a form on the page. */
export type Unsaved = { bead: boolean; page: boolean };

/**
 * The route from the location hash. With unsaved text, a move that would lose it asks first; on No the route stays,
 * and so do the Back and Forward entries. The question is not the browser's own, so the move is stopped at once and
 * made again on Yes.
 *
 * A link or a set hash is stopped in `navigate`, before it adds an entry. Back and Forward cannot always be stopped
 * there (Chromium lets a page cancel them only after a press on it), so when they have arrived the page goes back to the
 * entry they left, and then asks. While any question is open the address stays: a move then does nothing.
 */
export function useRoute(dirty: Unsaved): Route {
  const [route, setRoute] = useState(readRoute);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    let current = location.hash;
    let key = navigation.currentEntry?.key ?? '';
    /**
     * The one move that may go on, by its address or by the history entry it goes to: `hashchange` does not ask again.
     * It ends with that move, also when the move fails.
     */
    let agreed: { hash: string } | { entry: string } | undefined;
    const loses = (from: string, to: string): boolean => {
      const { beadId } = parseRoute(from);
      const { bead, page } = dirtyRef.current;
      return (!(beadId !== undefined && gone.has(beadId)) && leavesDraft(bead, from, to)) || leavesPage(page, from, to);
    };
    /** False when it did not arrive: the entry is gone, or another move overtook it. */
    const go = async (to: string): Promise<boolean> => {
      const r = navigation.traverseTo(to);
      const [arrived] = await Promise.allSettled([r.committed, r.finished]);
      return arrived.status === 'fulfilled';
    };
    const onNavigate = (e: NavigateEvent) => {
      if ((e.navigationType !== 'push' && e.navigationType !== 'replace') || !e.hashChange) return;
      const next = new URL(e.destination.url).hash;
      if (asking()) return e.preventDefault();
      if ((agreed && 'hash' in agreed && agreed.hash === next) || !loses(location.hash, next)) return void (agreed = { hash: next });
      e.preventDefault();
      const replaces = e.navigationType === 'replace';
      void ask(LEAVE_DRAFT).then((yes) => {
        if (!yes) return;
        agreed = { hash: next };
        if (replaces) location.replace(next);
        else location.hash = next;
        // Not moved: no `hashchange` comes to end it.
        if (location.hash !== next) agreed = undefined;
      });
    };
    const onHash = () => {
      const next = location.hash;
      const there = navigation.currentEntry?.key;
      const asked = agreed !== undefined && ('hash' in agreed ? agreed.hash === next : agreed.entry === there);
      agreed = undefined;
      if (asking()) {
        if (there !== key) void go(key);
        return;
      }
      if (!asked && loses(current, next)) {
        // Another move can overtake this one. That move is then the one that counts.
        void go(key)
          .then(() => ask(LEAVE_DRAFT))
          .then((yes) => {
            if (!yes || there === undefined) return;
            const move = { entry: there };
            agreed = move;
            return go(there).then((arrived) => void (!arrived && agreed === move && (agreed = undefined)));
          });
        return;
      }
      setRoute(readRoute());
      current = location.hash;
      key = navigation.currentEntry?.key ?? '';
    };
    navigation.addEventListener('navigate', onNavigate);
    addEventListener('hashchange', onHash);
    return () => {
      navigation.removeEventListener('navigate', onNavigate);
      removeEventListener('hashchange', onHash);
    };
  }, []);
  return route;
}
