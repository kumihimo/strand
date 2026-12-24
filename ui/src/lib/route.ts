import type { Question } from './question.ts';
import { SETTINGS_SECTIONS, isSettingsSection, type SettingsSection } from './settings.ts';

/** The page, what is selected on it, and the bead in the drawer: `#/<page>[/<epic, milestone or section of Settings>][?bead=<id>]`. */
export type Route = { view: 'board' | 'epics' | 'milestones' | 'settings'; beadId?: string; epicId?: string; milestoneId?: string; section?: SettingsSection };

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function parseRoute(hash: string): Route {
  const at = hash.indexOf('?');
  const [view, id] = (at < 0 ? hash : hash.slice(0, at)).replace(/^#\/?/, '').split('/');
  const beadId = at < 0 ? undefined : new URLSearchParams(hash.slice(at)).get('bead');
  const bead = beadId ? { beadId } : {};
  // Old links name the bead in the path: #/board/<id>.
  if (view === 'board') return { view, ...(id ? { beadId: safeDecode(id) } : {}), ...bead };
  if (view === 'epics') return { view, ...(id ? { epicId: safeDecode(id) } : {}), ...bead };
  if (view === 'milestones') return { view, ...(id ? { milestoneId: safeDecode(id) } : {}), ...bead };
  // Setup is the Tools section of Settings; old #/setup links open it.
  if (view === 'setup') return { view: 'settings', section: 'tools', ...bead };
  // One there is not is Settings, which opens on its first section.
  if (view === 'settings') return { view, ...(isSettingsSection(id) ? { section: id } : {}), ...bead };
  // No page named, or one there is no more, such as #/brief and #/review in an old address.
  return { view: 'board', ...bead };
}

export function routeHref(r: Route): string {
  const selected = r.epicId ?? r.milestoneId ?? r.section;
  return `#/${r.view}${selected === undefined ? '' : `/${encodeURIComponent(selected)}`}${r.beadId === undefined ? '' : `?bead=${encodeURIComponent(r.beadId)}`}`;
}

/** The page on screen with this bead in the drawer; with no bead, the drawer closed. */
export const beadHref = (now: Route, beadId: string | undefined): string => routeHref({ ...now, beadId });

/** Another page. The bead in the drawer stays open, here and in the two below. */
export const viewHref = (now: Route, view: Route['view']): string => routeHref({ view, beadId: now.beadId });
export const epicHref = (now: Route, epicId: string): string => routeHref({ view: 'epics', epicId, beadId: now.beadId });
export const milestoneHref = (now: Route, milestoneId: string): string => routeHref({ view: 'milestones', milestoneId, beadId: now.beadId });

export const sectionHref = (now: Route, section: SettingsSection): string => routeHref({ view: 'settings', section, beadId: now.beadId });

/** What is asked before an unsaved edit, change request or comment is lost. */
export const LEAVE_DRAFT: Question = { title: 'Leave without saving?', text: 'Your unsaved text will be lost.', yes: 'Leave', no: 'Keep editing', destructive: true };

/** The bead detail's tabs, in order. */
export const DETAIL_TABS = [
  ['story', 'Story'],
  ['criteria', 'Criteria'],
  ['spec', 'Spec'],
  ['activity', 'Activity'],
  ['artefacts', 'Artefacts'],
  ['files', 'Files'],
  ['review', 'Review'],
] as const;
export type DetailTab = (typeof DETAIL_TABS)[number][0];

/** The tabs of the session's side, in order. */
export const SESSION_TABS = [
  ['session', 'Session'],
  ['diff', 'Diff'],
] as const;
export type SessionTab = (typeof SESSION_TABS)[number][0];

/** The tabs that show the bead's text, where Edit sits and the edit form stays open. */
export const EDIT_TABS: ReadonlySet<string> = new Set<DetailTab>(['story', 'criteria', 'spec']);

/** Switching the bead detail from tab `from` to `to` would unmount the edit form or the change request (they live on the EDIT_TABS) with unsaved text. */
export function tabLeavesDraft(dirty: boolean, from: string, to: string): boolean {
  return dirty && EDIT_TABS.has(from) && !EDIT_TABS.has(to);
}

/** What a form on the page belongs to: its page, or the section of Settings. */
const formOf = (r: Route): string => (r.view === 'settings' ? (r.section ?? SETTINGS_SECTIONS[0].id) : r.view);

/** Moving from `from` to `to` would lose unsaved text in a form on the page: it shows another page or section. */
export function leavesPage(dirty: boolean, from: string, to: string): boolean {
  return dirty && formOf(parseRoute(from)) !== formOf(parseRoute(to));
}

/**
 * Moving from `from` to `to` would lose unsaved text in the drawer: it closes the bead or shows another one. The drawer
 * stays across pages, so a move that keeps the bead keeps the draft.
 */
export function leavesDraft(dirty: boolean, from: string, to: string): boolean {
  return dirty && parseRoute(from).beadId !== parseRoute(to).beadId;
}
