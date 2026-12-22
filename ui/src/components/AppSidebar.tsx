import { useEffect, useRef } from 'react';
import { FlagIcon, GitPullRequestIcon, LayersIcon, MessagesSquareIcon, NewspaperIcon, PanelLeftCloseIcon, PanelLeftOpenIcon, SettingsIcon, SquareKanbanIcon, type LucideIcon } from 'lucide-react';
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

function Item({ view, label, current, counts }: P & { view: SidebarView; label: string }) {
  const route = useCurrentRoute();
  const Icon = ICONS[view];
  const count = navCount(view, counts);
  const active = current === view;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton asChild isActive={active} tooltip={count ? `${label} (${count.title})` : label}>
        <a href={viewHref(route, view)} aria-current={active ? 'page' : undefined}>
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
  return (
    <SidebarMenuItem>
      <SidebarMenuButton type="button" tooltip={live ? 'Workspace chat (live)' : 'Workspace chat'} aria-label={live ? 'Workspace chat (live)' : 'Workspace chat'} data-live={live} onClick={onOpen}>
        <MessagesSquareIcon />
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
  const label = pinned ? 'Collapse sidebar' : 'Expand sidebar';
  const Icon = pinned ? PanelLeftCloseIcon : PanelLeftOpenIcon;
  return (
    <SidebarMenuItem>
      <SidebarMenuButton type="button" tooltip={label} aria-label={label} onClick={onToggle}>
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
export function AppSidebar({ onPeek, pinned, onTogglePin, chatLive, onOpenChat, ...p }: P & { onPeek: (on: boolean) => void; pinned: boolean; onTogglePin: () => void; chatLive: boolean; onOpenChat: () => void }) {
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
                <Item key={v.view} view={v.view} label={v.label} {...p} />
              ))}
              <WorkspaceChat live={chatLive} onOpen={onOpenChat} />
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          {foot.map((v) => (
            <Item key={v.view} view={v.view} label={v.label} {...p} />
          ))}
          <PinToggle pinned={pinned} onToggle={onTogglePin} />
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  );
}
