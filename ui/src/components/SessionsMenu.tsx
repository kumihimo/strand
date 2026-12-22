import { useEffect, useRef, useState, type Ref } from 'react';
import { cn } from 'cn';
import { endHost, getHost, killHost, type HostState, type TerminalList } from '../api.ts';
import { chatName } from '../../../src/core/chats.ts';
import { endPrompt, hostLine, KILL_PROMPT } from '../lib/host.ts';
import { sessionRows, type SessionRow } from '../lib/terminal.ts';
import { Button } from './ui/button.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './ui/dropdown-menu.tsx';

type P = {
  /** Undefined until the first load, and after a failed fetch with nothing loaded. */
  list: TerminalList | undefined;
  /** The last fetch failed. */
  failed: boolean;
  cards: { id: string; title: string }[];
  /** Open the Board with this bead selected, expand the panel and focus its terminal. */
  onOpen: (beadId: string) => void;
  /** Open a manager chat's panel. */
  onOpenChat: (scope: string, title?: string) => void;
  /** So the caller can return focus to the button. */
  buttonRef?: Ref<HTMLButtonElement>;
  /** Opens the menu each time it changes to a new number above 0 (Go > Sessions… in the desktop app). */
  openRequest?: number;
};

/** "started 5 min ago" or "started just now": an ended row's age is since the start, not since the exit. */
const startedAgo = (since: string) => (since === 'just now' ? 'started just now' : `started ${since} ago`);

/**
 * The header's Sessions menu: how many sessions the session host runs, End host, the live cockpit terminals across
 * beads and a jump to one. Over an older app's session host (after an update) it says the sessions are read-only;
 * over one that does not answer it says so, and End host kills it. Radix gives it the menu
 * keys (arrows, Home, End, type-ahead), Escape and outside click, and puts focus back on the button on close.
 */
export function SessionsMenu({ list, failed, cards, onOpen, onOpenChat, buttonRef, openRequest = 0 }: P) {
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState<HostState>();
  const [endError, setEndError] = useState<string>();
  // Each open asks which host runs; a failed ask shows the menu as before.
  useEffect(() => {
    if (!open) return;
    setEndError(undefined);
    let live = true;
    getHost().then(
      (h) => live && setHost(h),
      () => live && setHost(undefined),
    );
    return () => {
      live = false;
    };
  }, [open]);
  const [ending, setEnding] = useState(false);
  const readOnly = host?.running === true && host.readOnly ? host : undefined;
  // A hung host (RFC 0005 section 3): End host kills it and its tree instead.
  const notAnswering = host?.running === false && 'notAnswering' in host ? host.message : undefined;
  // A chosen row sends focus to its terminal: the menu must not pull it back to the button as it closes.
  const chosen = useRef(false);
  useEffect(() => {
    if (openRequest === 0) return;
    chosen.current = false;
    setOpen(true);
  }, [openRequest]);

  const { live, ended } = sessionRows(list?.terminals ?? [], cards, Date.now());
  const note =
    list === undefined ? (failed ? 'Terminals are not available.' : 'Loading sessions.')
    : !list.available ? list.reason || 'Terminals are not available.'
    : live.length === 0 ? 'No sessions are open.'
    : undefined;

  const row = (r: SessionRow) => (
    <DropdownMenuItem
      key={r.terminalId}
      className="flex-col items-start gap-0"
      onSelect={() => {
        chosen.current = true;
        if (r.chat === undefined) onOpen(r.beadId);
        else onOpenChat(r.chat, r.title);
      }}
    >
      <span className="font-semibold">{r.chat === undefined ? r.beadId : chatName(r.chat)}</span>
      {r.title && <span className="max-w-full truncate">{r.title}</span>}
      <span className="text-xs text-muted-foreground">
        {r.mode} · {r.exitCode === undefined ? r.since : `Ended (code ${r.exitCode}) · ${startedAgo(r.since)}`}
      </span>
    </DropdownMenuItem>
  );

  const showRows = (live.length > 0 || ended.length > 0) && list?.available;

  /** End host: the host ends its sessions and exits; a host that does not answer is killed with its tree. */
  const endTheHost = () => {
    const hung = notAnswering !== undefined;
    if (!window.confirm(hung ? KILL_PROMPT : endPrompt(live.length))) return;
    setEnding(true);
    setEndError(undefined);
    const done = hung ? killHost().then((r) => r.killed) : endHost().then(() => true);
    done
      .then(
        (ok) => (ok ? setHost({ running: false }) : setEndError('The session host could not be killed.')),
        (e: unknown) => setEndError(`Could not end the host: ${e instanceof Error ? e.message : String(e)}`),
      )
      .finally(() => setEnding(false));
  };

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(o) => {
        if (o) chosen.current = false;
        setOpen(o);
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          ref={buttonRef}
          variant="outline"
          className={cn('sessbtn', live.length > 0 && 'has')}
          aria-label={live.length > 0 ? `Sessions (${live.length})` : 'Sessions'}
        >
          <span className="sesslabel">Sessions</span>
          {live.length > 0 && <span className="sesscount">{` (${live.length})`}</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        aria-label="Sessions"
        className="max-h-[60vh] w-[360px] max-w-[calc(100vw-28px)]"
        onCloseAutoFocus={(e) => chosen.current && e.preventDefault()}
      >
        {host?.running && <p className="px-2 py-1.5 text-xs text-muted-foreground">{hostLine(live.length)}</p>}
        {readOnly && <p className="px-2 py-1.5 text-xs">{readOnly.message}</p>}
        {notAnswering && <p className="px-2 py-1.5 text-xs text-destructive">{notAnswering}</p>}
        {(host?.running || notAnswering) && (
          <>
            <DropdownMenuItem
              variant="destructive"
              disabled={ending}
              onSelect={(e) => {
                // Stay open, so the outcome shows here.
                e.preventDefault();
                endTheHost();
              }}
            >
              {ending ? 'Ending the host…' : 'End host'}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        )}
        {endError && <p className="px-2 py-1.5 text-xs text-destructive">{endError}</p>}
        {note && <p className="px-2 py-1.5 text-xs text-muted-foreground">{note}</p>}
        {showRows && (
          <>
            {live.map(row)}
            {ended.length > 0 && live.length > 0 && <DropdownMenuSeparator />}
            {ended.map(row)}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
