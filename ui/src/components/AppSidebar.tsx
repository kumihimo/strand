import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { FlagIcon, GitPullRequestIcon, LayersIcon, MessageSquareIcon, NewspaperIcon, PanelLeftCloseIcon, PanelLeftOpenIcon, SettingsIcon, SquareKanbanIcon, type LucideIcon } from 'lucide-react';
import { viewHref } from '../lib/route.ts';
import { useCurrentRoute } from '../useRoute.ts';
import { SIDEBAR_VIEWS, navCount, type SidebarView } from '../lib/views.ts';
import { Dot } from './SessionLight.tsx';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from './ui/sidebar.tsx';

const ICONS: Record<SidebarView, LucideIcon> = {
  brief: NewspaperIcon,
  board: SquareKanbanIcon,
  epics: LayersIcon,
  milestones: FlagIcon,
  review: GitPullRequestIcon,
  settings: SettingsIcon,
};

type P = { current: string; counts: { review: number; approve: number } | undefined };
type Shell = {
  onPeek: (on: boolean) => void;
  pinned: boolean;
  onTogglePin: () => void;
  /** Set to the way to open and close the sidebar while the window is narrow, where it is a sheet over the page. */
  sheetToggle: RefObject<(() => void) | undefined>;
  chatLive: boolean;
  onOpenChat: () => void;
};

/** The tooltip of an item. None in the sheet, which shows the words, and where an open tooltip would take the first Esc. */
function useHint(): (text: string) => string | undefined {
  const { isMobile } = useSidebar();
  return (text) => (isMobile ? undefined : text);
}

function Item({ view, label, current, counts, onPick }: P & { view: SidebarView; label: string; onPick: () => void }) {
  const route = useCurrentRoute();
  const hint = useHint();
  const Icon = ICONS[view];
  const count = navCount(view, counts);
  const active = current === view;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={active} tooltip={hint(count ? `${label} (${count.title})` : label)}>
        <a href={viewHref(route, view)} aria-current={active ? 'page' : undefined} onClick={onPick}>
          <Icon />
          <span>{label}</span>
        </a>
      </SidebarMenuButton>
      {count && (
        <>
          <SidebarMenuBadge title={count.title}>{count.n}</SidebarMenuBadge>
          {/* Collapsed to icons the badge is hidden; a dot on the icon says there is something waiting. */}
          <span className="navdot rounded-full bg-primary" aria-hidden />
        </>
      )}
    </SidebarMenuItem>
  );
}

/** Opens the workspace's manager chat beside the page. A live chat has a light. */
function WorkspaceChat({ live, onOpen }: { live: boolean; onOpen: () => void }) {
  const hint = useHint();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton type="button" tooltip={hint(live ? 'Workspace chat (live)' : 'Workspace chat')} aria-label={live ? 'Workspace chat (live)' : 'Workspace chat'} data-live={live} onClick={onOpen}>
        <MessageSquareIcon />
        <span>Workspace chat</span>
      </SidebarMenuButton>
      {live && (
        <>
          <SidebarMenuBadge><Dot state="terminal" /></SidebarMenuBadge>
          <span className="navdot rounded-full bg-info" aria-hidden />
        </>
      )}
    </SidebarMenuItem>
  );
}

/** Expands or collapses the sidebar, at its foot under Settings. Its label says what a click does. */
function PinToggle({ pinned, onToggle }: { pinned: boolean; onToggle: () => void }) {
  const hint = useHint();
  const label = pinned ? 'Collapse sidebar' : 'Expand sidebar';
  const Icon = pinned ? PanelLeftCloseIcon : PanelLeftOpenIcon;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton type="button" tooltip={hint(label)} aria-label={label} onClick={onToggle}>
        <Icon />
        <span>{label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}

/** Hover this long before the collapsed sidebar expands, so passing over it on the way elsewhere does not. */
const PEEK_DELAY_MS = 250;

/**
 * The views, VS Code style (ADR 0030): a column of icons under the title bar. Hovering expands it over the page
 * with its labels; the toggle under Settings, View > Toggle Sidebar or Ctrl+B pin it open.
 */
export function AppSidebar({ onPeek, pinned, onTogglePin, chatLive, onOpenChat, sheetToggle, ...p }: P & Shell) {
  const { isMobile: sheet, openMobile, setOpenMobile } = useSidebar();
  useEffect(() => {
    sheetToggle.current = sheet ? () => setOpenMobile(!openMobile) : undefined;
  }, [sheetToggle, sheet, openMobile, setOpenMobile]);
  /** Where focus goes as the sheet closes: to the page picked, or back to where it was. The chat takes it itself. */
  const goTo = useRef<'page' | 'back' | 'chat'>('back');
  const cameFrom = useRef<Element>(null);
  useLayoutEffect(() => {
    if (!openMobile) return;
    cameFrom.current = document.activeElement;
    return () => {
      const to = goTo.current;
      goTo.current = 'back';
      if (to === 'chat') return;
      const was = cameFrom.current;
      // Opened from the View menu, whose item is gone: its button, which the menu bar keeps as its Tab stop.
      const back = was?.isConnected && was !== document.body && !was.closest('[role="menu"]') ? was : document.querySelector('.appbar [role="menubar"] [tabindex="0"]');
      const el = to === 'back' && back instanceof HTMLElement ? back : document.querySelector<HTMLElement>('.pagecol > main');
      // Once the sheet no longer keeps focus inside.
      requestAnimationFrame(() => el?.focus({ preventScroll: true }));
    };
  }, [openMobile]);
  const closeSheet = (to: 'page' | 'back' | 'chat') => {
    if (!sheet) return;
    goTo.current = to;
    setOpenMobile(false);
  };
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const enter = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => onPeek(true), PEEK_DELAY_MS);
  };
  const leave = () => {
    clearTimeout(timer.current);
    onPeek(false);
  };
  const top = SIDEBAR_VIEWS.filter((v) => v.place === 'top');
  const foot = SIDEBAR_VIEWS.filter((v) => v.place === 'foot');
  return (
    <Sidebar collapsible="icon" aria-label="Views" onMouseEnter={enter} onMouseLeave={leave} className="top-(--header-height) h-[calc(100svh-var(--header-height))]!">
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {top.map((v) => (
                <Item key={v.view} view={v.view} label={v.label} onPick={() => closeSheet('page')} {...p} />
              ))}
              <WorkspaceChat live={chatLive} onOpen={() => (closeSheet('chat'), onOpenChat())} />
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          {foot.map((v) => (
            <Item key={v.view} view={v.view} label={v.label} onPick={() => closeSheet('page')} {...p} />
          ))}
          <PinToggle pinned={sheet || pinned} onToggle={sheet ? () => closeSheet('back') : onTogglePin} />
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
