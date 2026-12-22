import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TerminalInfo } from '../../src/host/terminal-api.ts';
import { ApiError, getBoard, getSetup, getTerminals, type TerminalList } from './api.ts';
import { notifyChanged, useOnChanged } from './changes.ts';
import { ChatPanel } from './components/ChatPanel.tsx';
import { NewBead } from './components/NewBead.tsx';
import { Alert, AlertAction, AlertDescription } from './components/ui/alert.tsx';
import { Button } from './components/ui/button.tsx';
import { TooltipProvider } from './components/ui/tooltip.tsx';
import { boardHref } from './lib/route.ts';
import { acceptResult } from './lib/detail.ts';
import { liveChats, type OpenChat } from './lib/chat.ts';
import { layoutClasses } from './lib/drawer.ts';
import { withTerminal } from './lib/terminal.ts';
import { useDrawers } from './useDrawers.ts';
import { SIDEBAR_KEY, headerCounts, readSidebarOpen, sidebarPinToggle, sidebarToggle } from './lib/views.ts';
import { useUnloadGuard } from './useUnloadGuard.ts';
import { useRoute } from './useRoute.ts';
import { usePoll } from './usePoll.ts';
import { SessionsMenu } from './components/SessionsMenu.tsx';
import { Board, focusTerminalOf } from './views/Board.tsx';
import { BriefView } from './views/Brief.tsx';
import { EpicsView } from './views/Epics.tsx';
import { MilestonesView } from './views/Milestones.tsx';
import { ReviewView } from './views/Review.tsx';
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
  const route = useRoute(editDirty);
  const [error, setError] = useState<string>();
  const [counts, setCounts] = useState<{ review: number; approve: number }>();
  const [creating, setCreating] = useState(false);
  const newBtn = useRef<HTMLButtonElement>(null);
  const onError = useCallback((e: unknown) => setError(e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e)), []);

  // First run: while a required tool is missing or old, open on Setup instead of the Brief (ADR 0029).
  useEffect(() => {
    let skipped = false;
    try {
      skipped = sessionStorage.getItem(SKIP_KEY) === '1';
    } catch {
      // Storage blocked: treat as not skipped.
    }
    getSetup().then(
      (s) => {
        if (landOnSetup(s, route.view, skipped)) location.hash = SETUP_HASH;
      },
      () => {},
    );
    // Once per load: the route at load time decides.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The banner is dismissible and also clears on navigation.
  useEffect(() => setError(undefined), [route.view, route.beadId, route.epicId]);

  // Header counts (review, awaiting approval): refetched on navigation, on every poll and after any write (create, approve).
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
  // Sessions run in the session host and outlive the window: only an unsaved edit guards an unload.
  useUnloadGuard(editDirty);
  const [drawers, toggleDrawer, expandForSession] = useDrawers();
  // Bead titles for the Sessions menu, from the same board fetch as the counts.
  const [cards, setCards] = useState<{ id: string; title: string }[]>([]);
  const stopFocus = useRef<() => void>(undefined);
  useEffect(() => () => stopFocus.current?.(), []);
  // The panel is expanded before focus is sent: a collapsed panel is inert.
  const openSession = useCallback(
    (beadId: string) => {
      expandForSession();
      location.hash = boardHref(beadId);
      stopFocus.current?.();
      stopFocus.current = focusTerminalOf(beadId, () => sessionsBtn.current?.focus());
    },
    [expandForSession],
  );

  // The manager chat beside the page. It stays open across views; closing it leaves the chat running and gives focus
  // back to what opened it.
  const [chat, setChat] = useState<OpenChat>();
  const chatOpener = useRef<Element>(null);
  const openChat = useCallback((c: OpenChat) => {
    stopFocus.current?.();
    if (!document.activeElement?.closest('.chatpane')) chatOpener.current = document.activeElement;
    setChat(c);
  }, []);
  const closeChat = useCallback(() => {
    setChat(undefined);
    const el = chatOpener.current;
    requestAnimationFrame(() => (el instanceof HTMLElement && el.isConnected && el !== document.body ? el : sessionsBtn.current)?.focus());
  }, []);
  const chatsLive = useMemo(() => liveChats(terminals?.terminals ?? []), [terminals]);

  const refreshCount = useCallback(() => {
    getBoard().then((b) => {
      setCounts(headerCounts(b.cards));
      setCards(b.cards.map((c) => ({ id: c.id, title: c.title })));
    }, onError);
    refreshTerminals();
  }, [onError, refreshTerminals]);
  useEffect(refreshCount, [route.view, route.beadId, refreshCount]);
  usePoll(refreshCount, POLL_MS);
  useOnChanged(refreshCount);

  // True while the dialog is open; a create that resolves after the dialog closed must not navigate.
  const dialogOpen = useRef(false);
  const open = () => {
    dialogOpen.current = true;
    setCreating(true);
  };
  const close = useCallback(() => {
    dialogOpen.current = false;
    setCreating(false);
    // After the dialog unmounts, so focus lands on a rendered button.
    requestAnimationFrame(() => newBtn.current?.focus());
  }, []);
  const created = useCallback(
    (id: string) => {
      if (!dialogOpen.current) {
        notifyChanged();
        return;
      }
      close();
      location.hash = boardHref(id);
      notifyChanged();
    },
    [close],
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
  const sidebarRef = useRef(sidebarOpen);
  sidebarRef.current = sidebarOpen;
  const theme = useTheme();
  const menu = useMenu({
    newBead: () => !dialogOpen.current && openRef.current(),
    sessions: () => setSessionsRequest((n) => n + 1),
    toggleSidebar: () => setSidebarOpen(!sidebarRef.current),
    theme: theme.choose,
  });

  return (
    <TooltipProvider delayDuration={300}>
      <SidebarProvider open={sidebarOpen || peek} onOpenChange={onSidebarChange} className={peek && !sidebarOpen ? 'peek min-h-0 flex-1 flex-col [&_[data-slot=sidebar-container]]:shadow-lg' : 'min-h-0 flex-1 flex-col'}>
        <header className="appbar border-b bg-card">
          <img src={iconUrl} alt="" aria-hidden className="appicon" />
          <h1 className="sr-only">Strand</h1>
          <AppMenubar menus={menu.menus} open={menu.open} onOpenChange={menu.setOpen} onAction={menu.run} selected={`theme:${theme.theme}`} />
          <span className="spacer" />
          <SessionsMenu list={terminals} failed={terminalsFailed} cards={cards} onOpen={openSession} onOpenChat={(scope, title) => openChat({ scope, title })} buttonRef={sessionsBtn} openRequest={sessionsRequest} />
          <Button ref={newBtn} type="button" onClick={open} aria-haspopup="dialog">+ New bead</Button>
        </header>
        <div className="appbody">
          <AppSidebar current={route.view} counts={counts} onPeek={setPeek} pinned={sidebarOpen} onTogglePin={togglePin} chatLive={chatsLive.has('workspace')} onOpenChat={() => openChat({ kind: 'workspace', scope: 'workspace' })} />
          <div className="appcol">
            {error && (
              <Alert variant="destructive" className="rounded-none border-x-0 border-t-0 px-3.5">
                <AlertDescription className="text-destructive">{error}</AlertDescription>
                <AlertAction className="top-1">
                  <Button variant="outline" size="sm" type="button" onClick={() => setError(undefined)}>Dismiss</Button>
                </AlertAction>
              </Alert>
            )}
            <div className={chat ? 'approw chatting' : 'approw'}>
            <main className={route.view === 'board' ? ['boardview', ...(route.beadId ? layoutClasses(drawers, true) : ['nosel'])].join(' ') : undefined}>
              {route.view === 'brief' && <BriefView onError={onError} />}
              {route.view === 'board' && (
                <Board
                  selected={route.beadId}
                  onError={onError}
                  terminals={terminals}
                  onTerminalsChanged={refreshTerminals}
                  onTerminalStarted={terminalStarted}
                  drawers={drawers}
                  onToggleDrawer={toggleDrawer}
                  onExpandForSession={expandForSession}
                  onEditDirty={setEditDirty}
                />
              )}
              {route.view === 'epics' && <EpicsView selected={route.epicId} onError={onError} liveChats={chatsLive} onOpenChat={openChat} />}
              {route.view === 'milestones' && <MilestonesView selected={route.milestoneId} onError={onError} liveChats={chatsLive} onOpenChat={openChat} />}
              {route.view === 'review' && <ReviewView onError={onError} />}
              {route.view === 'settings' && <SettingsView onError={onError} />}
            </main>
              {chat && (
                <ChatPanel
                  key={chat.scope}
                  chat={chat}
                  list={terminals}
                  onTerminalsChanged={refreshTerminals}
                  onTerminalStarted={terminalStarted}
                  onClose={closeChat}
                  onError={onError}
                />
              )}
            </div>
          </div>
        </div>
      </SidebarProvider>
      {creating && <NewBead onClose={close} onCreated={created} />}
    </TooltipProvider>
  );
}
