export type Route = { view: 'brief' | 'board' | 'epics' | 'milestones' | 'review' | 'settings'; beadId?: string; epicId?: string; milestoneId?: string };

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function parseRoute(hash: string): Route {
  const [view, id] = hash.replace(/^#\/?/, '').split('/');
  if (view === 'board') return id ? { view, beadId: safeDecode(id) } : { view };
  if (view === 'epics') return id ? { view, epicId: safeDecode(id) } : { view };
  if (view === 'milestones') return id ? { view, milestoneId: safeDecode(id) } : { view };
  if (view === 'review') return { view };
  // Setup is the Tools section of Settings; old #/setup links open it.
  if (view === 'settings' || view === 'setup') return { view: 'settings' };
  return { view: 'brief' };
}

/** What is asked before an edit form with unsaved changes is unmounted. */
export const LEAVE_DRAFT = 'Leave the edit form? Your unsaved changes will be lost.';

/** The bead detail's tabs, in order. */
export const DETAIL_TABS = [
  ['story', 'Story'],
  ['criteria', 'Criteria'],
  ['spec', 'Spec'],
  ['activity', 'Activity'],
  ['artefacts', 'Artefacts'],
  ['diff', 'Diff'],
] as const;
export type DetailTab = (typeof DETAIL_TABS)[number][0];

/** The tabs that show the bead's text, where Edit sits and the edit form stays open. */
export const EDIT_TABS: ReadonlySet<string> = new Set<DetailTab>(['story', 'criteria', 'spec']);

/** Switching the bead detail from tab `from` to `to` would unmount the edit form (it lives on the EDIT_TABS) with unsaved changes. */
export function tabLeavesDraft(dirty: boolean, from: string, to: string): boolean {
  return dirty && EDIT_TABS.has(from) && !EDIT_TABS.has(to);
}

/** Moving from `from` to `to` would unmount an edit form that holds unsaved changes. */
export function leavesDraft(dirty: boolean, from: string, to: string): boolean {
  return dirty && JSON.stringify(parseRoute(from)) !== JSON.stringify(parseRoute(to));
}

export const boardHref =(id: string): string => `#/board/${encodeURIComponent(id)}`;
export const epicHref = (id: string): string => `#/epics/${encodeURIComponent(id)}`;
export const milestoneHref = (id: string): string => `#/milestones/${encodeURIComponent(id)}`;
