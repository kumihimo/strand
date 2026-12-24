import { Suspense, lazy, useCallback, useEffect, useId, useRef, useState } from 'react';
import { cn } from 'cn';
import { XIcon } from 'lucide-react';
import type { TerminalInfo } from '../../../src/host/terminal-api.ts';
import { chatName, manageArgs } from '../../../src/core/chats.ts';
import { getChat, releaseChat, startChat, type ChatBody, type TerminalList } from '../api.ts';
import { useOnChanged } from '../changes.ts';
import { chatTerminal, releaseQuestion, resumeOptions, type OpenChat } from '../lib/chat.ts';
import { messageOf } from '../lib/errors.ts';
import { keepFocus } from '../keepFocus.ts';
import { firstEnabled } from '../lib/terminal.ts';
import { useApi } from '../useApi.ts';
import { usePoll } from '../usePoll.ts';
import { usePreparing } from '../usePreparing.ts';
import { useStopTerminal } from '../useStopTerminal.ts';
import { ask } from './Ask.tsx';
import { CopyCommand } from './CopyCommand.tsx';
import { IconButton } from './IconButton.tsx';
import { Loading, Notice } from './Notice.tsx';
import { TerminalBoundary } from './TerminalBoundary.tsx';
import { Button } from './ui/button.tsx';
import { Field, FieldLabel } from './ui/field.tsx';
import { NativeSelect, NativeSelectOption } from './ui/native-select.tsx';

const TerminalPane = lazy(() => import('./TerminalPane.tsx').then((m) => ({ default: m.TerminalPane })));

const POLL_MS = 15_000;
const actions = 'mb-2 flex flex-wrap items-center gap-2';

/** Ended terminals of released chats: their output is not shown again. The server drops them a few minutes later. */
const released = new Set<string>();

type P = {
  chat: OpenChat;
  /** The cockpit's terminal list (undefined until the first answer). */
  list: TerminalList | undefined;
  onTerminalsChanged: () => void;
  /** A terminal the server just started, to show before the next fetch. */
  onTerminalStarted: (t: TerminalInfo) => void;
  /** Only the title bar shows, because the bead drawer has the room. The chat stays mounted. */
  collapsed: boolean;
  onExpand: () => void;
  onClose: () => void;
  /** A new number each time the chat is asked for: focus comes here, also when it was open. */
  asked: number;
  onError: (e: unknown) => void;
};

/**
 * A manager chat beside the page: Start chat, Stop, Resume, Release and the terminal. Closing it leaves the chat
 * running. App gives it a key per chat, so nothing of one chat shows on another.
 */
export function ChatPanel({ chat, list, onTerminalsChanged, onTerminalStarted, collapsed, onExpand, onClose, asked, onError }: P) {
  const { scope } = chat;
  const name = chatName(scope, chat.title);
  const terminals = list?.terminals ?? [];
  const shown = chatTerminal(terminals, scope, released);
  const live = shown && !shown.exited ? shown : undefined;

  // The Resume list changes when a session of the chat starts or ends.
  const { data, reload } = useApi(() => getChat(scope), live?.id ?? 'idle', onError);
  usePoll(reload, POLL_MS);
  useOnChanged(reload);
  const changed = useCallback(() => {
    onTerminalsChanged();
    return reload();
  }, [onTerminalsChanged, reload]);

  const [busy, setBusy] = useState(false);
  const [releasing, setReleasing] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [resumeId, setResumeId] = useState<string>();
  const preparing = usePreparing(busy);
  const stopper = useStopTerminal(live?.id, changed, setProblem);
  const heading = useId();
  const resumeField = useId();
  const aside = useRef<HTMLElement>(null);
  const stopBtn = useRef<HTMLButtonElement>(null);
  // Opened: focus comes here. A live chat's terminal takes it from there as it loads; one on screen gets it at once.
  useEffect(() => (aside.current?.querySelector<HTMLElement>('.xterm textarea') ?? aside.current)?.focus(), [asked]);

  const resume = live ? [] : resumeOptions(data?.sessions ?? []);
  const resumeValue = resume.find((r) => r.sessionId === resumeId)?.sessionId ?? resume[0]?.sessionId;
  const idle = !live && !busy && !releasing;

  const begin = (body: ChatBody) => {
    setBusy(true);
    setProblem(undefined);
    setNotice(undefined);
    startChat(scope, body)
      .then(
        ({ terminal }) => {
          // In the list before `busy` clears, so Start chat does not flash back and invite a 409.
          onTerminalStarted(terminal);
          onTerminalsChanged();
        },
        (e) => setProblem(messageOf(e)),
      )
      .finally(() => setBusy(false));
  };
  const release = async (pressed: HTMLElement) => {
    if (!(await ask(releaseQuestion(data?.sessions ?? [])))) return;
    keepFocus(pressed, nextAction);
    setReleasing(true);
    setProblem(undefined);
    setNotice(undefined);
    releaseChat(scope)
      .then(
        (r) => {
          for (const t of terminals) if (t.chat === scope && t.exited) released.add(t.id);
          setNotice(r.warning ?? 'Released. Start chat begins a new conversation.');
        },
        (e) => setProblem(messageOf(e)),
      )
      .then(changed)
      .finally(() => setReleasing(false));
  };
  const nextAction = () => aside.current?.querySelector<HTMLElement>('[data-actions] button:not(:disabled)');
  /** Ctrl+Shift+F6 in the terminal: focus goes to Stop, else the first control of the panel. */
  const leaveTerminal = () => firstEnabled<HTMLButtonElement>([stopBtn.current, aside.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')])?.focus();

  const command = chat.kind && ['strand manage', ...manageArgs({ kind: chat.kind, scope })].join(' ');
  return (
    <aside ref={aside} tabIndex={-1} aria-labelledby={heading} className={cn('session chatpane border-l bg-muted text-sm focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring max-[900px]:border-t max-[900px]:border-l-0', collapsed && 'chatbar')}>
      <div className={cn('flex items-center gap-2', !collapsed && 'mb-2')}>
        <h3 id={heading} className="min-w-0 flex-1 truncate font-semibold" title={name}>{name}</h3>
        {collapsed && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            aria-expanded={false}
            aria-label="Expand the chat"
            onClick={() => {
              onExpand();
              // The button goes, so focus moves to the panel.
              aside.current?.focus();
            }}
          >
            Expand
          </Button>
        )}
        <IconButton icon={XIcon} label="Close the chat panel" hint="Close. A live chat keeps running." onClick={onClose} />
      </div>
      <div className="chatbody">
      {!list && <Loading>Checking…</Loading>}
      {list && !list.available && (command ? <CopyCommand command={command} what="this chat" reason={list.reason} /> : <Notice>Terminal unavailable: {list.reason}</Notice>)}
      {list?.available && (
        <>
          <div className={actions} data-actions>
            {!live && <Button type="button" disabled={!idle} onClick={() => begin({ mode: 'start' })}>Start chat</Button>}
            {live && (
              <Button ref={stopBtn} type="button" variant="outline" disabled={stopper.busy} onClick={(e) => (keepFocus(e.currentTarget, nextAction), stopper.stop(live.id))}>
                {stopper.busy ? 'Stopping…' : 'Stop'}
              </Button>
            )}
            {resume.length > 0 && (
              <Button type="button" variant="outline" disabled={!idle} onClick={(e) => void release(e.currentTarget)}>{releasing ? 'Releasing…' : 'Release'}</Button>
            )}
            {preparing && <span className="text-muted-foreground" role="status">Preparing sessions…</span>}
            {stopper.note && <span className="text-warning" role="status">{stopper.note}</span>}
          </div>
          {resumeValue && (
            <Field orientation="horizontal" className={actions}>
              <FieldLabel className="flex-none!" htmlFor={resumeField}>Resume</FieldLabel>
              <NativeSelect className="min-w-0 max-w-full" id={resumeField} value={resumeValue} onChange={(e) => setResumeId(e.target.value)}>
                {resume.map((r) => (
                  <NativeSelectOption key={r.sessionId} value={r.sessionId}>{r.label}</NativeSelectOption>
                ))}
              </NativeSelect>
              <Button type="button" variant="outline" disabled={!idle} onClick={() => begin({ mode: 'resume', sessionId: resumeValue })}>Resume</Button>
            </Field>
          )}
          {problem && <Notice kind="error">{problem}</Notice>}
          {notice && <Notice>{notice}</Notice>}
          {shown ? (
            <TerminalBoundary command={command}>
              <Suspense fallback={<Loading>Loading terminal…</Loading>}>
                <TerminalPane key={shown.id} terminalId={shown.id} label={`Terminal for ${name}`} focus={live !== undefined} onEnded={changed} onLeave={leaveTerminal} />
              </Suspense>
            </TerminalBoundary>
          ) : (
            <p className="text-muted-foreground">This chat plans, files and edits beads and messages their sessions. It edits no files and approves nothing.</p>
          )}
        </>
      )}
      </div>
    </aside>
  );
}
