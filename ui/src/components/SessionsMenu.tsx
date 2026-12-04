import { useEffect, useRef, useState, type Ref } from 'react';
import { cn } from 'cn';
import { endHost, getHost, type HostState, type TerminalList } from '../api.ts';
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
  /** So the caller can return focus to the button. */
  buttonRef?: Ref<HTMLButtonElement>;
  /** Opens the menu each time it changes to a new number above 0 (Go > Sessions… in the desktop app). */
  openRequest?: number;
};

/** "started 5 min ago" or "started just now": an ended row's age is since the start, not since the exit. */
const startedAgo = (since: string) => (since === 'just now' ? 'started just now' : `started ${since} ago`);

/**
 * The header's Sessions menu: live cockpit terminals across beads, and a jump to one. Over an older app's
 * session host (after an update) it says the sessions are read-only and offers End host. Radix gives it the menu
 * keys (arrows, Home, End, type-ahead), Escape and outside click, and puts focus back on the button on close.
 */
export function SessionsMenu({ list, failed, cards, onOpen, buttonRef, openRequest = 0 }: P) {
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
  const readOnly = host?.running === true && host.readOnly ? host : undefined;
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
        onOpen(r.beadId);
      }}
    >
      <span className="font-semibold">{r.beadId}</span>
      {r.title && <span className="max-w-full truncate">{r.title}</span>}
      <span className="text-xs text-muted-foreground">
        {r.mode} · {r.exitCode === undefined ? r.since : `Ended (code ${r.exitCode}) · ${startedAgo(r.since)}`}
      </span>
    </DropdownMenuItem>
  );

  const showRows = (live.length > 0 || ended.length > 0) && list?.available;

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
        {readOnly && (
          <>
            <p className="px-2 py-1.5 text-xs">{readOnly.message}</p>
            <DropdownMenuItem
              variant="destructive"
              onSelect={(e) => {
                // Stay open, so the outcome shows here.
                e.preventDefault();
                const n = live.length;
                const ask = n === 0 ? 'End the session host?' : `End ${n} session${n === 1 ? '' : 's'}? Each Claude session is asked to stop.`;
                if (!window.confirm(ask)) return;
                endHost().then(
                  () => setHost({ running: false }),
                  (e: unknown) => setEndError(`Could not end the host: ${e instanceof Error ? e.message : String(e)}`),
                );
              }}
            >
              End host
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
