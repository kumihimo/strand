import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { LEAVE_DRAFT, beadHref, leavesDraft, parseRoute, routeHref, viewHref, type Route } from './lib/route.ts';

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

/**
 * The route from the location hash. While `dirty` (the drawer holds unsaved text), a move that would lose the text
 * asks first; on No the route stays, and so do the Back and Forward entries.
 *
 * A link or a set hash is stopped in `navigate`, before it adds an entry. Back and Forward cannot always be stopped
 * there (Chromium lets a page cancel them only after a press on it), so they are asked about when they have arrived,
 * and No goes back to the entry they left.
 */
export function useRoute(dirty = false): Route {
  const [route, setRoute] = useState(readRoute);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  useEffect(() => {
    let current = location.hash;
    let key = navigation.currentEntry?.key ?? '';
    /** The address a Yes in `navigate` let through: `hashchange` does not ask again. */
    let agreed: string | undefined;
    const refused = (from: string, to: string): boolean => {
      const { beadId } = parseRoute(from);
      return !(beadId !== undefined && gone.has(beadId)) && leavesDraft(dirtyRef.current, from, to) && !confirm(LEAVE_DRAFT);
    };
    const onNavigate = (e: NavigateEvent) => {
      if ((e.navigationType !== 'push' && e.navigationType !== 'replace') || !e.hashChange) return;
      const next = new URL(e.destination.url).hash;
      if (refused(location.hash, next)) e.preventDefault();
      else agreed = next;
    };
    const onHash = () => {
      const next = location.hash;
      const asked = agreed === next;
      agreed = undefined;
      if (!asked && refused(current, next)) {
        const r = navigation.traverseTo(key);
        // Another move can overtake this one. That move is then the one that counts.
        r.committed?.catch(() => {});
        r.finished?.catch(() => {});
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
