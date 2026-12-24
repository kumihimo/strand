import { cn } from 'cn';
import { flushSync } from 'react-dom';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BeadCard, BeadStart } from '../../src/cockpit/model.ts';
import type { ContainerKind } from '../../src/core/container-rules.ts';
import type { TerminalInfo } from '../../src/host/terminal-api.ts';
import { ApiError, getBoard, getSetup, getStarts, getTerminals, type TerminalList } from './api.ts';
import { notifyChanged, useOnChanged } from './changes.ts';
import { AskHost, questionOpen } from './components/Ask.tsx';
import { BeadHovers } from './components/BeadHover.tsx';
import { ChatPanel } from './components/ChatPanel.tsx';
import { NewBead } from './components/NewBead.tsx';
import { Notice } from './components/Notice.tsx';
import { PaneEdge } from './components/PaneEdge.tsx';
import { PlusIcon } from 'lucide-react';
import { Alert, AlertAction, AlertDescription } from './components/ui/alert.tsx';
import { Button } from './components/ui/button.tsx';
import { TooltipProvider } from './components/ui/tooltip.tsx';
import { acceptResult } from './lib/detail.ts';
import { liveChats, type OpenChat } from './lib/chat.ts';
import { layoutClasses } from './lib/drawer.ts';
import { epicHref, milestoneHref, parseRoute } from './lib/route.ts';
import { withTerminal } from './lib/terminal.ts';
import { useDrawers } from './useDrawers.ts';
import { useNarrow } from './useNarrow.ts';
import { usePanes } from './usePanes.ts';
import { SIDEBAR_KEY, approveCount, readSidebarOpen, sidebarPinToggle, sidebarToggle } from './lib/views.ts';
import { useUnloadGuard } from './useUnloadGuard.ts';
import { RouteContext, openBead, useRoute } from './useRoute.ts';
import { usePoll } from './usePoll.ts';
import { SessionsMenu } from './components/SessionsMenu.tsx';
import { Board, focusTerminalOf } from './views/Board.tsx';
import { BeadDetail } from './views/BeadDetail.tsx';
import { EpicsView } from './views/Epics.tsx';
import { MilestonesView } from './views/Milestones.tsx';
import { SettingsView } from './views/Settings.tsx';
import { landOnSetup, SETUP_HASH, SKIP_KEY } from './lib/setup.ts';
import { AppMenubar } from './components/AppMenubar.tsx';
import iconUrl from '../../electron/icon.png';
import { useMenu } from './useMenu.ts';
import { useTheme } from './useTheme.ts';
import { AppSidebar } from './components/AppSidebar.tsx';
import { SidebarProvider } from './components/ui/sidebar.tsx';


/** Matches the views' poll and the server's 15 s cache TTL. */
const POLL_MS = 15_000;

export function App() {
  // The edit form holds unsaved changes: a route change asks first, and so does closing the window.
  const [editDirty, setEditDirty] = useState(false);
  // The same for a form on the page (the Edit form of Epics and Milestones, Settings), and for New bead, which stays across pages.
  const [pageDirty, setPageDirty] = useState(false);
  const [newDirty, setNewDirty] = useState(false);
  const route = useRoute({ bead: editDirty, page: pageDirty });
  const [error, setError] = useState<string>();
  const [warning, setWarning] = useState<string>();
  const [toApprove, setToApprove] = useState<number>();
  const [creating, setCreating] = useState<ContainerKind | 'bead'>();
  /** The button that opened New bead, New epic or New milestone. */
  const opener = useRef<HTMLElement | null>(null);
  const newBtn = useRef<HTMLButtonElement>(null);
  const onError = useCallback((e: unknown) => setError(e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e)), []);

  // First run: while a required tool is missing or old, open on Setup instead of the Board (ADR 0029).
  useEffect(() => {
    const start = location.hash;
    let skipped = false;
    try {
      skipped = sessionStorage.getItem(SKIP_KEY) === '1';
    } catch {
      // Storage blocked: treat as not skipped.
    }
    getSetup().then(
      (s) => {
        if (landOnSetup(s, start, skipped)) location.hash = SETUP_HASH;
      },
      () => {},
    );
    // Once per load: the address at load time decides.
  }, []);

  // The banner is dismissible and also clears on navigation.
  useEffect(() => setError(undefined), [route.view, route.beadId, route.epicId, route.section]);

  // The count of beads to approve: refetched on navigation, on every poll and after any write (create, approve).
  // The terminal list rides the same poll (one timer). It lives here so the close-window warning works on every view.
  const [terminals, setTerminals] = useState<TerminalList>();
  const [terminalsFailed, setTerminalsFailed] = useState(false);
  const sessionsBtn = useRef<HTMLButtonElement>(null);
  // Each list request gets a number. A response is applied only if nothing later was: a later request, or a
  // terminal merged in locally (a request issued before the start would show the bead without its terminal).
  const issued = useRef(0);
  const applied = useRef(0);
  const refreshTerminals = useCallback(() => {
    const seq = ++issued.current;
    getTerminals().then(
      (t) => {
        if (!acceptResult(seq, applied.current)) return;
        applied.current = seq;
        setTerminals(t);
        setTerminalsFailed(false);
      },
      (e) => {
        setTerminalsFailed(true);
        onError(e);
      },
    );
  }, [onError]);
  const terminalStarted = useCallback((t: TerminalInfo) => {
    applied.current = issued.current;
    setTerminals((prev) => withTerminal(prev ?? { available: true, terminals: [] }, t));
  }, []);
  // Sessions run in the session host and outlive the window: only unsaved text guards an unload.
  useUnloadGuard(editDirty || pageDirty || newDirty);
  const [drawers, toggleDrawer, expandPanel] = useDrawers();
  // The chat and the drawer under each other (900 px and narrower) leave the page no room. The one opened or used last
  // is shown; the other is only its bar.
  const [chat, setChat] = useState<OpenChat>();
  const [chatAsked, setChatAsked] = useState(0);
  const [front, setFront] = useState<'drawer' | 'chat'>('drawer');
  const narrow = useNarrow();
  const stacked = narrow && chat !== undefined && route.beadId !== undefined;
  const drawerBar = stacked && front === 'chat';
  const chatBar = stacked && front === 'drawer';
  const shownDrawers = drawerBar ? { ...drawers, panel: true } : drawers;
  const expandForSession = useCallback(() => {
    setFront('drawer');
    expandPanel();
  }, [expandPanel]);
  const [sessionAsked, setSessionAsked] = useState(0);
  /** Its session is wanted, not only the drawer: the Session tab shows too. */
  const showSession = useCallback(() => {
    expandForSession();
    setSessionAsked((n) => n + 1);
  }, [expandForSession]);
  useEffect(() => {
    if (route.beadId) setFront('drawer');
  }, [route.beadId]);
  // The beads by id, for the drawer's relations and the Sessions menu's titles, from the same board fetch as the counts.
  const [cards, setCards] = useState<BeadCard[]>([]);
  const cardsById = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  // The start of every bead's story, for the hover in any view.
  const starts = useRef<ReadonlyMap<string, BeadStart>>(new Map());
  const stopFocus = useRef<() => void>(undefined);
  useEffect(() => () => stopFocus.current?.(), []);
  // The panel is expanded before focus is sent: a collapsed panel is inert.
  const openSession = useCallback(
    (beadId: string) => {
      showSession();
      openBead(beadId);
      stopFocus.current?.();
      stopFocus.current = focusTerminalOf(beadId, () => sessionsBtn.current?.focus());
    },
    [showSession],
  );

  // The drawer closed: focus goes to the bead's row on the page, else to the page. Not when something else took it.
  const page = useRef<HTMLElement>(null);
  const lastBead = useRef(route.beadId);
  useEffect(() => {
    const was = lastBead.current;
    lastBead.current = route.beadId;
    if (!was || route.beadId || document.activeElement !== document.body) return;
    // preventScroll: the page keeps its place.
    (page.current?.querySelector<HTMLElement>(`[data-bead-id="${CSS.escape(was)}"]`) ?? page.current)?.focus({ preventScroll: true });
  }, [route.beadId]);

  // The manager chat beside the page. It stays open across views; closing it leaves the chat running and gives focus
  // back to what opened it.
  const chatOpener = useRef<Element>(null);
  const openChat = useCallback((c: OpenChat) => {
    stopFocus.current?.();
    if (!document.activeElement?.closest('.chatpane')) chatOpener.current = document.activeElement;
    setChat(c);
    setChatAsked((n) => n + 1);
    setFront('chat');
  }, []);
  const closeChat = useCallback(() => {
    setChat(undefined);
    const el = chatOpener.current;
    requestAnimationFrame(() => (el instanceof HTMLElement && el.isConnected && el !== document.body ? el : sessionsBtn.current)?.focus());
  }, []);
  usePanes();
  const openTitle = route.beadId && cardsById.get(route.beadId)?.title;
  const chatsLive = useMemo(() => liveChats(terminals?.terminals ?? []), [terminals]);

  const refreshCount = useCallback(() => {
    getBoard().then((b) => {
      setToApprove(approveCount(b.cards));
      setCards(b.cards);
    }, onError);
    // Quiet when it fails: the board has said so, and the hovers keep what they had.
    getStarts().then((all) => (starts.current = new Map(all.map((b) => [b.id, b]))), () => {});
    refreshTerminals();
  }, [onError, refreshTerminals]);
  useEffect(refreshCount, [route.view, route.beadId, refreshCount]);
  usePoll(refreshCount, POLL_MS);
  useOnChanged(refreshCount);

  // True while the dialog is open; a create that resolves after the dialog closed must not navigate.
  const dialogOpen = useRef(false);
  const open = (what: ContainerKind | 'bead' = 'bead', from: HTMLElement | null = newBtn.current) => {
    dialogOpen.current = true;
    opener.current = from;
    setCreating(what);
  };
  const close = useCallback(() => {
    dialogOpen.current = false;
    setCreating(undefined);
    // After the dialog unmounts, so focus lands on a rendered button.
    requestAnimationFrame(() => opener.current?.focus());
  }, []);
  const created = useCallback(
    (id: string, what: ContainerKind | 'bead') => {
      if (!dialogOpen.current) {
        notifyChanged();
        return;
      }
      dialogOpen.current = false;
      // Focus is on the button before the move: with unsaved text in the drawer it asks, and a No comes back here.
      flushSync(() => setCreating(undefined));
      opener.current?.focus();
      const now = parseRoute(location.hash);
      if (what === 'bead') openBead(id);
      else location.hash = what === 'epic' ? epicHref(now, id) : milestoneHref(now, id);
      notifyChanged();
    },
    [],
  );

  // The desktop app's menu bar and its page-handled keys (ADR 0030). Opening New bead twice is a no-op.
  const [sessionsRequest, setSessionsRequest] = useState(0);
  const openRef = useRef(open);
  openRef.current = open;
  // The sidebar: collapsed by default, pinned open by its toggle (remembered per viewer), and expanded over the
  // page while the pointer is on it (peek). Its own Ctrl+B is ignored in a terminal (back one character, tmux).
  const [sidebarOpen, setSidebarOpenState] = useState(readSidebarOpen);
  const [peek, setPeek] = useState(false);
  const setSidebarOpen = useCallback((v: boolean) => {
    setSidebarOpenState(v);
    try {
      localStorage.setItem(SIDEBAR_KEY, String(v));
    } catch {
      // Not remembered, still applied.
    }
  }, []);
  const onSidebarChange = useCallback(
    (v: boolean) => {
      if (questionOpen()) return;
      const next = sidebarToggle({ pinned: sidebarOpen, peek }, v, !!document.activeElement?.closest('.xterm'));
      setPeek(next.peek);
      if (next.pinned !== sidebarOpen) setSidebarOpen(next.pinned);
    },
    [sidebarOpen, peek, setSidebarOpen],
  );
  const togglePin = useCallback(() => {
    const next = sidebarPinToggle({ pinned: sidebarOpen, peek });
    setPeek(next.peek);
    setSidebarOpen(next.pinned);
  }, [sidebarOpen, peek, setSidebarOpen]);
  /** In a narrow window the sidebar is a sheet, which it opens and closes itself. */
  const sidebarSheet = useRef<() => void>(undefined);
  const sidebarRef = useRef(sidebarOpen);
  sidebarRef.current = sidebarOpen;
  const theme = useTheme();
  const menu = useMenu({
    newBead: () => !dialogOpen.current && openRef.current(),
    sessions: () => setSessionsRequest((n) => n + 1),
    toggleSidebar: () => (sidebarSheet.current ? sidebarSheet.current() : setSidebarOpen(!sidebarRef.current)),
    theme: theme.choose,
  });

  return (
    <RouteContext value={route}>
    <TooltipProvider delayDuration={300}>
    <BeadHovers starts={starts}>
      <SidebarProvider open={sidebarOpen || peek} onOpenChange={onSidebarChange} className={peek && !sidebarOpen ? 'peek min-h-0 flex-1 flex-col [&_[data-slot=sidebar-container]]:shadow-lg' : 'min-h-0 flex-1 flex-col'}>
        <header className="appbar border-b bg-card">
          <img src={iconUrl} alt="" aria-hidden className="appicon" />
          <h1 className="sr-only">Strand</h1>
          <AppMenubar menus={menu.menus} open={menu.open} onOpenChange={menu.setOpen} onAction={menu.run} selected={`theme:${theme.theme}`} />
          <span className="spacer" />
          <SessionsMenu list={terminals} failed={terminalsFailed} cards={cards} onOpen={openSession} onOpenChat={(scope, title) => openChat({ scope, title })} buttonRef={sessionsBtn} openRequest={sessionsRequest} />
          <Button ref={newBtn} type="button" onClick={() => open()} aria-haspopup="dialog" aria-label="+ New bead">
            <PlusIcon aria-hidden="true" />
            New bead
          </Button>
        </header>
        <div className="appbody">
          <AppSidebar current={route.view} toApprove={toApprove} onPeek={setPeek} pinned={sidebarOpen} onTogglePin={togglePin} sheetToggle={sidebarSheet} chatLive={chatsLive.has('workspace')} onOpenChat={() => openChat({ kind: 'workspace', scope: 'workspace' })} />
          <div className="appcol">
            {warning && <Notice kind="warning" className="my-0 rounded-none border-x-0 border-t-0 px-3.5" action={<Button variant="outline" size="xs" type="button" onClick={() => setWarning(undefined)}>Dismiss</Button>}>{warning}</Notice>}
            {error && (
              <Alert variant="destructive" className="rounded-none border-x-0 border-t-0 px-3.5">
                {/* A long error scrolls in its place. The browser gives a scroller with nothing to press in it a tab stop. */}
                <AlertDescription className="max-h-[min(15vh,120px)] overflow-auto scrollbar-gutter-stable text-destructive [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring">{error}</AlertDescription>
                <AlertAction className="top-1">
                  <Button variant="outline" size="xs" type="button" onClick={() => setError(undefined)}>Dismiss</Button>
                </AlertAction>
              </Alert>
            )}
            <div
              className={chat ? 'approw chatting' : 'approw'}
              onFocus={(e) => {
                // Side by side, the pane in use is the one to keep if the window gets narrow.
                if (!stacked && e.target.closest('.detail, .chatpane, .paneedge')) setFront(e.target.closest('.chatpane, [data-edge^="chat"]') ? 'chat' : 'drawer');
              }}
            >
              <div className={['pagecol', ...(route.beadId ? ['drawer', ...layoutClasses(shownDrawers, true)] : [])].join(' ')}>
                <main ref={page} tabIndex={-1} className={cn('focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring', route.view === 'board' && (route.beadId ? 'boardview' : 'boardview nosel'))}>
                  {route.view === 'board' && (
                    <Board selected={route.beadId} onError={onError} terminals={terminals} onTerminalsChanged={refreshTerminals} onTerminalStarted={terminalStarted} onExpandForSession={showSession} />
                  )}
                  {route.view === 'epics' && <EpicsView selected={route.epicId} onError={onError} liveChats={chatsLive} onOpenChat={openChat} onDirty={setPageDirty} onWarning={setWarning} onNew={(from) => open('epic', from)} />}
                  {route.view === 'milestones' && <MilestonesView selected={route.milestoneId} onError={onError} liveChats={chatsLive} onOpenChat={openChat} onDirty={setPageDirty} onWarning={setWarning} onNew={(from) => open('milestone', from)} />}
                  {route.view === 'settings' && <SettingsView section={route.section} theme={theme.theme} onTheme={theme.choose} onError={onError} onDirty={setPageDirty} />}
                </main>
                {route.beadId && !shownDrawers.panel && <PaneEdge edge="drawer" expanded={drawers.wide} onExpanded={(wide) => wide !== drawers.wide && toggleDrawer('wide')} />}
                {/* Outside the page, so a move to another page keeps it mounted: its terminal, draft and tab stay. */}
                {route.beadId && (
                  <BeadDetail
                    id={route.beadId}
                    cards={cardsById}
                    terminals={terminals}
                    onTerminalStarted={terminalStarted}
                    drawers={shownDrawers}
                    onToggleDrawer={(which) => (drawerBar && which === 'panel' ? expandForSession() : toggleDrawer(which))}
                    onExpandForSession={showSession}
                    sessionAsked={sessionAsked}
                    liveChats={chatsLive}
                    onEditDirty={setEditDirty}
                    onChanged={notifyChanged}
                    onWarning={setWarning}
                    afterDelete={() => newBtn.current}
                    onError={onError}
                  />
                )}
              </div>
              {chat && !chatBar && <PaneEdge edge={narrow ? 'chatStacked' : 'chat'} />}
              {chat && (
                <ChatPanel
                  key={chat.scope}
                  chat={chat}
                  list={terminals}
                  onTerminalsChanged={refreshTerminals}
                  onTerminalStarted={terminalStarted}
                  collapsed={chatBar}
                  onExpand={() => flushSync(() => setFront('chat'))}
                  onClose={closeChat}
                  asked={chatAsked}
                  onError={onError}
                />
              )}
            </div>
          </div>
        </div>
      </SidebarProvider>
      {/* Focus stays on the row that was pressed, so say what opened and how to get there. */}
      <p className="sr-only" role="status">{route.beadId ? `Bead ${route.beadId} opened${openTitle ? `: ${openTitle}` : ''}. F6 moves between the page and the bead.` : ''}</p>
      {creating && <NewBead what={creating} onClose={close} onCreated={(id) => created(id, creating)} onDirty={setNewDirty} />}
      <AskHost />
    </BeadHovers>
    </TooltipProvider>
    </RouteContext>
  );
}
