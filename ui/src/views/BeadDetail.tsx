import { Suspense, lazy, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { cn } from 'cn';
import { createPortal } from 'react-dom';
import type { BeadCard, BeadDetail as Detail } from '../../../src/cockpit/model.ts';
import type { TerminalInfo } from '../../../src/host/terminal-api.ts';
import { ApiError, StaleBeadError, addComment, approveSpec, getBead, releaseBead, requestChanges, startSession, type SessionBody, type TerminalList } from '../api.ts';
import { COMMENT_MAX, commentProblem } from '../../../src/core/bead-rules.ts';
import { useDirty } from '../useDirty.ts';
import { Artefacts } from '../components/Artefacts.tsx';
import { BeadActions } from '../components/BeadActions.tsx';
import { BeadHover } from '../components/BeadHover.tsx';
import { FilesTab } from '../components/FilesTab.tsx';
import { ContainerActions } from '../components/ContainerActions.tsx';
import { DataTable } from '../components/DataTable.tsx';
import { DiffTab } from '../components/DiffTab.tsx';
import { CopyCommand } from '../components/CopyCommand.tsx';
import { CopyId } from '../components/CopyId.tsx';
import { useDiff, type DiffState } from '../useDiff.ts';
import { usePreparing } from '../usePreparing.ts';
import { useStopTerminal } from '../useStopTerminal.ts';
import { TerminalBoundary } from '../components/TerminalBoundary.tsx';
import { EditBead, type EditOutcome } from '../components/EditBead.tsx';
import { EpicDot } from '../components/EpicDot.tsx';
import { ExtraPills, Pill, PriorityPill, StatusPill } from '../components/Pill.tsx';
import { PrButton } from '../components/PrButton.tsx';
import { ReviewTab } from '../components/ReviewTab.tsx';
import { RelationChips } from '../components/RelationChips.tsx';
import { RelationsDialog } from '../components/RelationsDialog.tsx';
import { SessionLight } from '../components/SessionLight.tsx';
import { ask } from '../components/Ask.tsx';
import { Loading, Nothing, Notice } from '../components/Notice.tsx';
import { Hint, IconButton } from '../components/IconButton.tsx';
import { useDiscard } from '../components/useDiscard.tsx';
import { Markdown } from '../components/Markdown.tsx';
import { Button } from '../components/ui/button.tsx';
import { Field, FieldError, FieldLabel } from '../components/ui/field.tsx';
import { TableCell, TableRow } from '../components/ui/table.tsx';
import { NativeSelect, NativeSelectOption } from '../components/ui/native-select.tsx';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs.tsx';
import { Textarea } from '../components/ui/textarea.tsx';
import { ToggleGroup, ToggleGroupItem } from '../components/ui/toggle-group.tsx';
import { changedText,
  actionFactsOf,
  DESCRIPTION_LINES,
  DESIGN_LINES,
  NOTE_MAX,
  approveState,
  clampText,
  criteriaRows,
  hasProseLines,
  requestChangesProblem,
} from '../lib/detail.ts';
import { isContainer } from '../lib/containers.ts';
import { CHOICE, TAB } from '../lib/look.ts';
import { dueText } from '../lib/milestones.ts';
import { localMinute } from '../lib/date.ts';
import { newsNote, stageLabel } from '../lib/format.ts';
import { COMMENT_TABLE, SESSION_TABLE, sessionState, sortTable } from '../lib/tables.ts';
import type { Drawer, Drawers } from '../lib/drawer.ts';
import { firstEnabled, liveBeadIds, liveElsewhere, sessionButtons, terminalsOf } from '../lib/terminal.ts';
import { dropVerdict } from '../lib/views.ts';
import { DETAIL_TABS, EDIT_TABS, LEAVE_DRAFT, SESSION_TABS, milestoneHref, tabLeavesDraft, type DetailTab, type SessionTab } from '../lib/route.ts';
import { ChevronRightIcon, FlagIcon, PlusIcon, XIcon } from 'lucide-react';
import { closeBead, dropBead, isDeleted, useCurrentRoute } from '../useRoute.ts';
import { messageOf } from '../lib/errors.ts';
import { keepFocus } from '../keepFocus.ts';
import { useApi } from '../useApi.ts';
import { useStoredSort } from '../useStoredView.ts';
import { useOnChanged } from '../changes.ts';
import { usePoll } from '../usePoll.ts';

// xterm is about 340 KB: it loads when the first terminal is shown, not with the board.
const TerminalPane = lazy(() => import('../components/TerminalPane.tsx').then((m) => ({ default: m.TerminalPane })));

/** Same 15 s visible-only poll as the board (the server cache TTL). */
const POLL_MS = 15_000;

/** The drawer's edge, and its outline when F6 puts focus on it. */
const frame = '@container border-t focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring';

type P = {
  id: string;
  cards: Map<string, BeadCard>;
  /** The cockpit's terminal list (undefined until the first answer). */
  terminals: TerminalList | undefined;
  /** A terminal the server just started, to show before the next fetch. */
  onTerminalStarted: (t: TerminalInfo) => void;
  drawers: Drawers;
  onToggleDrawer: (which: Drawer) => void;
  onExpandForSession: () => void;
  /** A new number each time a session is started or asked for: the Session tab shows. */
  sessionAsked: number;
  /** The edit form holds unsaved changes: App guards route changes and closing the window. */
  onEditDirty: (dirty: boolean) => void;
  /** The epics and milestones whose manager chat is live. */
  liveChats: ReadonlySet<string>;
  onChanged: () => void;
  /** What a delete did not finish: the drawer is closed by then. */
  onWarning: (text: string | undefined) => void;
  /** What has the focus after a delete. */
  afterDelete: () => HTMLElement | null;
  onError: (e: unknown) => void;
};

/**
 * The bead in the drawer: its detail, session and terminal. App mounts one under the page and keeps it across pages, so
 * the terminal keeps its socket and scrollback.
 */
export function BeadDetail({ id, cards, terminals, onTerminalStarted, drawers, onToggleDrawer, onExpandForSession, sessionAsked, liveChats, onEditDirty, onChanged, onWarning, afterDelete, onError }: P) {
  const route = useCurrentRoute();
  const [failed, setFailed] = useState<string>();
  // Unsaved text: a draft in the edit form or a change request (told by BeadText), or a comment. The comment is kept
  // here, so another tab does not lose it. Shown on the collapsed details strip.
  const [dirty, setDirty] = useState(false);
  const [typed, setTyped] = useState({ id, text: '' });
  const comment = typed.id === id ? typed.text : '';
  // The typed reason of Close as won't do, and the bead typed in Relations.
  const [closing, setClosing] = useState(false);
  const onDeleted = () => {
    dropBead(id);
    onChanged();
  };
  const [linking, setLinking] = useState(false);
  const unsaved = dirty || closing || linking || comment.trim() !== '';
  useDirty(unsaved, onEditDirty);
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  const bodyId = useId();
  const leftId = useId();
  const panelBtn = useRef<HTMLButtonElement>(null);
  const hideBtn = useRef<HTMLButtonElement>(null);
  const showBtn = useRef<HTMLButtonElement>(null);
  const section = useRef<HTMLElement>(null);
  const bodyEl = useRef<HTMLDivElement>(null);
  const leftEl = useRef<HTMLDivElement>(null);
  const lastToggle = useRef<Drawer>(undefined);
  const toggleDrawer = (which: Drawer) => {
    lastToggle.current = which;
    onToggleDrawer(which);
  };
  // Focus after a toggle: the pressed button keeps it, or its counterpart when the pressed one is gone. Content that
  // is hidden (inert) must never hold focus: if it did, focus goes to the toggle.
  useEffect(() => {
    const t = lastToggle.current;
    lastToggle.current = undefined;
    if (t === 'details') return void (drawers.details ? showBtn : hideBtn).current?.focus();
    if (t === 'panel') return void panelBtn.current?.focus();
    if (t === 'wide') return; // its button stays in place and keeps focus
    const a = document.activeElement;
    if (!a) return;
    if (drawers.panel && bodyEl.current?.contains(a)) panelBtn.current?.focus();
    else if (drawers.details && leftEl.current?.contains(a)) showBtn.current?.focus();
  }, [drawers.details, drawers.panel, drawers.wide]);
  const { data, reload } = useApi(
    () => getBead(id).then((d) => (setFailed(undefined), d)),
    `bead:${id}`,
    (e) => {
      setFailed(id);
      onError(e);
    },
  );
  usePoll(reload, POLL_MS);
  // Any write, on the page above too. A bead just deleted has nothing to read.
  useOnChanged(useCallback(() => void (isDeleted(id) || reload()), [id, reload]));
  const [picked, setTab] = useState<DetailTab>('story');
  // An epic and a milestone have no code of their own, so no Review tab.
  const contains = data?.id === id && isContainer(data.type);
  const tab = contains && picked === 'review' ? 'story' : picked;
  // Session or Diff, until another bead is shown: each opens on its session, this one too when it comes back.
  const [beside, setBeside] = useState<{ id: string; tab: SessionTab }>({ id, tab: 'session' });
  if (beside.id !== id) setBeside({ id, tab: 'session' });
  const sessionTab = beside.id === id ? beside.tab : 'session';
  useEffect(() => setBeside((b) => ({ ...b, tab: 'session' })), [sessionAsked]);
  const diff = useDiff(id, data?.id === id && !drawers.panel && (sessionTab === 'diff' || (tab === 'files' && !drawers.details)));
  // Leaving Story, Criteria and Spec unmounts the edit form and the change request: unsaved text asks first, as a route change does.
  const switchTab = (next: DetailTab) => {
    const go = () => {
      // Read again, also when the Diff tab has them on screen.
      if (next === 'files') diff.read();
      setTab(next);
    };
    if (!tabLeavesDraft(dirty, tab, next)) return go();
    // The tab in use has the focus while it is asked: the one pressed would ask again as it gets it.
    const inUse = () => section.current?.querySelector<HTMLElement>('[role="tab"][data-state="active"]');
    void ask(LEAVE_DRAFT, inUse).then((yes) => {
      if (!yes) return;
      go();
      requestAnimationFrame(() => inUse()?.focus());
    });
  };
  // Keyed, so it is the same button before and after the bead has loaded, and keeps the focus.
  const close = <IconButton key="close" icon={XIcon} label="Close the bead" hint="Close. A live session keeps running." onClick={closeBead} />;
  if (!data || data.id !== id) {
    return (
      <section ref={section} tabIndex={-1} className={`detail ${frame}`} aria-label={`Bead ${id}`} aria-busy={failed !== id}>
        <div className="panelbar border-b bg-card">
          <div className="pbinfo -ml-1.5">
            <CopyId key={id} id={id} />
          </div>
          {close}
        </div>
        <div className="flex items-center justify-center">
          {failed === id ? (
            <Notice kind="error" className="w-auto" action={<Button type="button" variant="outline" size="xs" onClick={(e) => (keepFocus(e.currentTarget, () => section.current), reload())}>Retry</Button>}>
              Could not load {id}.
            </Notice>
          ) : (
            <Loading>Loading {id}…</Loading>
          )}
        </div>
      </section>
    );
  }
  const termOpen = liveBeadIds(terminals?.terminals ?? []).has(id);
  return (
    <section ref={section} tabIndex={-1} className={`detail ${frame}`} aria-label={`Bead ${id}: ${data.title}`}>
      {/* Too narrow for both, the open drawer keeps its buttons: the bead's id and title are right under them. */}
      <div className={cn('panelbar border-b bg-card', !drawers.panel && '@max-[380px]:px-2!')}>
        <div className={cn('pbinfo -ml-1.5', !drawers.panel && '@max-[380px]:hidden!')}>
          <CopyId key={id} id={id} />
          {termOpen && <SessionLight state="terminal" label="Terminal open" />}
          <span className="pbtitle text-xs font-medium" title={data.title}>{data.title}</span>
          <Pill>stage: {stageLabel(data.stage)}</Pill>
        </div>
        <div className="pbtools ml-auto">
          {data.pr && <PrButton pr={data.pr} label="Open PR" onError={onError} />}
          {!drawers.panel && !drawers.details && (
            <Button ref={hideBtn} type="button" variant="outline" size="xs" aria-expanded aria-controls={leftId} onClick={() => toggleDrawer('details')}>
              Hide details
            </Button>
          )}
          {/* Hide details gives the session the width. This gives the drawer the height. */}
          {!drawers.panel && (
            <Hint text={drawers.wide ? 'Give this drawer the height it had' : 'Make this drawer as tall as it can be'}>
              <Button type="button" variant="outline" size="xs" aria-pressed={drawers.wide} onClick={() => toggleDrawer('wide')}>
                {drawers.wide ? 'Shrink' : 'Expand'}
              </Button>
            </Hint>
          )}
          <Button ref={panelBtn} type="button" variant="outline" size="xs" aria-expanded={!drawers.panel} aria-controls={bodyId} onClick={() => toggleDrawer('panel')}>
            {drawers.panel ? 'Expand' : 'Collapse'}
          </Button>
        </div>
        {close}
      </div>
      <div id={bodyId} ref={bodyEl} className={`pbody${drawers.details ? ' dcol' : ''}${drawers.panel ? ' pcol' : ''}`} inert={drawers.panel}>
        {drawers.details && (
          <div className="strip border-r bg-card max-[900px]:border-r-0 max-[900px]:border-b">
            <IconButton ref={showBtn} icon={ChevronRightIcon} variant="outline" label="Show details" side="right" aria-expanded={false} aria-controls={leftId} onClick={() => toggleDrawer('details')} />
            <CopyId key={id} id={id} side="right" className="stripid text-muted-foreground min-[901px]:h-auto min-[901px]:w-6 min-[901px]:px-0 min-[901px]:py-1.5" />
            {unsaved && <SessionLight state="dirty" label="Unsaved edits" />}
          </div>
        )}
      <div id={leftId} ref={leftEl} className="left border-r max-[900px]:border-r-0 max-[900px]:border-b" inert={drawers.details}>
        <div className="px-3.5 pt-1.5 pb-0.5">
          <h2 className="mb-1 truncate text-sm font-semibold" title={data.title}>{data.title}</h2>
          <div className="flex flex-wrap items-center gap-1">
            {data.type === 'epic' && <EpicDot epic={data} />}
            <CopyId key={id} id={id} variant="outline" className="h-5 rounded-4xl px-2" />
            <PriorityPill priority={data.priority} />
            <StatusPill card={data} />
            {data.needsYou && <Pill variant="warning-solid" className="font-semibold" title="Claude is waiting for you">needs you</Pill>}
            <Pill>stage: {stageLabel(data.stage)}</Pill>
            <ExtraPills card={data} />
            <Pill>{data.type}</Pill>
            {data.branch && <Pill className="font-mono" title="Branch">⎇ {data.branch}</Pill>}
            {data.due && <Pill>{dueText(data)!.text}</Pill>}
            {data.repo && <Pill className="font-mono" title="Primary repo">repo: {data.repo}</Pill>}
            {data.milestone && (
              <BeadHover id={data.milestone} named>
                <a href={milestoneHref(route, data.milestone)} className="no-underline">
                  <Pill>
                    <FlagIcon aria-hidden="true" className="size-3" /> {data.milestoneTitle ?? data.milestone}
                  </Pill>
                </a>
              </BeadHover>
            )}
            {data.context.map((c) => (
              <Pill key={c} className="border-dashed font-mono" title="Context folder">+ {c}</Pill>
            ))}
            {data.live && <SessionLight state="working" label="Claude Code session live" />}
          </div>
        </div>
        {data.news && <Notice kind="warning" className="mx-3.5 w-auto">{newsNote(data)}</Notice>}
        <RelationChips relations={data.relations} epic={data.epic} cards={cards} />
        <Tabs value={tab} onValueChange={(v) => switchTab(v as DetailTab)} className="min-h-0 flex-1 gap-0">
          <div className="tabbar border-b">
            <TabsList variant="line" aria-label="Bead" className="max-w-full flex-wrap justify-start py-0 group-data-horizontal/tabs:h-auto">
              {DETAIL_TABS.filter(([k]) => !(contains && k === 'review')).map(([k, label]) => (
                <TabsTrigger key={k} value={k} className={TAB}>{label}</TabsTrigger>
              ))}
            </TabsList>
            <span className="ml-auto flex flex-wrap items-center justify-end gap-1.5">
              {/* Story, Criteria and Spec put their Edit button here (a portal). First, so the others stay where they are on a tab without it. */}
              <span ref={setSlot} className="flex-none empty:hidden" />
              <RelationsDialog key={data.id} d={data} cards={cards} onChanged={onChanged} onDirty={setLinking} />
              {isContainer(data.type) ? (
                <ContainerActions key={data.id} id={data.id} facts={{ ...actionFactsOf(data, termOpen), chat: liveChats.has(data.id) }} bar onChanged={onChanged} onDeleted={(warning) => (onWarning(warning), onDeleted())} afterDelete={afterDelete} />
              ) : (
                <BeadActions d={data} live={termOpen} onChanged={onChanged} onDirty={setClosing} onDeleted={onDeleted} />
              )}
            </span>
          </div>
          {/* One BeadText for the three tabs, so the edit form and the save messages stay while moving among them. */}
          {EDIT_TABS.has(tab) && <BeadText key={data.id} d={data} tab={tab} slot={slot} onApproved={onChanged} onError={onError} onDirty={setDirty} />}
          <TabsContent value="activity" className="dbody">
            <ActivityTab d={data} text={comment} onText={(text) => setTyped({ id, text })} onCommented={onChanged} />
          </TabsContent>
          <TabsContent value="artefacts" className="dbody">
            <Artefacts key={id} beadId={id} artefacts={data.artefacts} onError={onError} />
          </TabsContent>
          <TabsContent value="files" className="dbody">
            <FilesTab key={id} diff={diff} onFile={(path) => (diff.show(path), setBeside({ id, tab: 'diff' }))} />
          </TabsContent>
          <TabsContent value="review" className="dbody">
            <ReviewTab key={id} id={id} onChanged={onChanged} onFile={(path) => (diff.show(path, 'branch'), setBeside({ id, tab: 'diff' }))} />
          </TabsContent>
        </Tabs>
      </div>
      <SessionPane
        key={data.id}
        d={data}
        list={terminals}
        diff={diff}
        tab={sessionTab}
        onTab={(next) => {
          if (next === 'diff') diff.read();
          setBeside({ id, tab: next });
        }}
        onStarted={onTerminalStarted}
        onExpand={onExpandForSession}
        onChanged={onChanged}
      />
      </div>
    </section>
  );
}

const preBox = 'm-0 whitespace-pre-wrap rounded-lg border bg-muted px-2.5 py-2 font-mono text-xs [overflow-wrap:anywhere]';
const sectionHead = 'mb-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground';
const actions = 'flex flex-wrap items-center gap-2 py-2';

/**
 * Text cut to a few lines, with a Show more / Show less button. Collapsed, only the cut text is in the DOM.
 * `pre` shows it as typed; otherwise it is rendered as Markdown.
 */
function Clamped({ text, lines, pre }: { text: string; lines: number; pre?: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const c = clampText(text, lines);
  const shown = open || !c.cut ? text : c.text + '…';
  return (
    <>
      {pre ? <pre className={preBox} id={id}>{shown}</pre> : <Markdown text={shown} id={id} className="mb-1" />}
      {c.cut && (
        <Button type="button" variant="outline" size="xs" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
          {open ? 'Show less' : 'Show more'}
        </Button>
      )}
    </>
  );
}

const CRIT_MARK = { verified: '✓', unverified: '!', open: '○' } as const;
const CRIT_LABEL = { verified: 'verified', unverified: 'ticked, no evidence', open: 'open' } as const;

/**
 * The Story, Criteria and Spec tabs: the bead's text, Edit (in the tab row) and, on Criteria, Approve spec and Request
 * changes. One component for the three, so the edit form (a sheet) and the messages after a save stay across them.
 */
function BeadText({ d, tab, slot, onApproved, onError, onDirty }: { d: Detail; tab: DetailTab; slot: HTMLElement | null; onApproved: () => void; onError: (e: unknown) => void; onDirty: (dirty: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [warn, setWarn] = useState<string>();
  const [approveError, setApproveError] = useState<string>();
  const [asking, setAsking] = useState(false);
  // Kept here, so a look at the story or the spec does not lose it.
  const [note, setNote] = useState('');
  const [editDirty, setEditDirty] = useState(false);
  const unsaved = editDirty || (asking && note.trim() !== '');
  useDirty(unsaved, onDirty);
  const [sent, setSent] = useState(false);
  const askBtn = useRef<HTMLButtonElement>(null);
  // The form unmounts on Cancel and on success; put focus back on the button that opened it.
  const closeAsking = () => {
    setAsking(false);
    setNote('');
    requestAnimationFrame(() => askBtn.current?.focus());
  };
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<string>();
  const editBtn = useRef<HTMLButtonElement>(null);
  const closeEditing = (o?: EditOutcome) => {
    setEditing(false);
    setWarn(o?.warn);
    setApproveError(o?.notApproved === undefined ? undefined : `Saved. Not approved: ${o.notApproved}`);
    setSaved(o?.saved ? `Saved${o.changed.length ? `: ${changedText(o.changed)}` : ''}${o.approved ? '. Approved.' : ''}` : undefined);
    if (o?.saved) onApproved();
    requestAnimationFrame(() => editBtn.current?.focus());
  };
  const approval = approveState(d);
  const rows = criteriaRows(d.criteria);
  // Before approval the criteria may be free text: show it as typed.
  const prose = !d.planApprovedAt && hasProseLines(d.acceptance);
  const doApprove = () => {
    setBusy(true);
    setWarn(undefined);
    setApproveError(undefined);
    // The version on screen: a spec Claude rewrote since the last poll is not approved unseen.
    approveSpec(d.id, d.version)
      .then(
        (r) => {
          setWarn(r.warn);
          onApproved();
        },
        (e) => {
          if (e instanceof StaleBeadError) {
            setApproveError(`${e.message} Not approved: check the newer spec, then approve again.`);
            onApproved();
          } else if (e instanceof ApiError && e.status === 409) setApproveError(e.message);
          else onError(e);
        },
      )
      .finally(() => setBusy(false));
  };
  return (
    <>
      {d.editable &&
        !editing &&
        slot &&
        createPortal(
          <Button
            ref={editBtn}
            type="button"
            variant="outline" size="xs"
            disabled={busy}
            onClick={() => (setSaved(undefined), setWarn(undefined), setApproveError(undefined), setSent(false), setEditing(true))}
          >
            Edit
          </Button>,
          slot,
        )}
      <TabsContent value={tab} className="dbody">
        {/* The edit form is a sheet over the page; the tab stays as it is behind it. */}
        {editing && <EditBead d={d} onClose={closeEditing} onDirty={setEditDirty} />}
        {saved && <Notice kind="done">{saved}</Notice>}
        {tab === 'story' &&
          (d.description?.trim() ? <Clamped text={d.description} lines={DESCRIPTION_LINES} /> : <Nothing>No story written yet.</Nothing>)}
        {tab === 'criteria' && (
          <div className="mb-2">
            <h4 className={sectionHead}>
              Criteria
              {d.planApprovedAt && <span className="normal-case"> · plan approved {localMinute(d.planApprovedAt)}</span>}
            </h4>
            {d.criteriaChanged && (
              <Notice kind="warning">The criteria no longer match the approved baseline. Claude should show you the change and ask before going on.</Notice>
            )}
            {rows.length === 0 && !prose && <Nothing>No acceptance criteria written yet.</Nothing>}
            {prose && <Clamped text={d.acceptance ?? ''} lines={DESIGN_LINES} pre />}
            {rows.length > 0 && !prose && (
              <ul>
                {rows.map((r, i) => (
                  <li key={i} className="flex flex-wrap items-baseline gap-x-2 border-b py-0.5 text-xs">
                    <span className={cn('w-[1.2em] flex-none text-center', r.state === 'verified' ? 'text-success' : r.state === 'unverified' ? 'text-warning' : 'text-muted-foreground')} role="img" aria-label={CRIT_LABEL[r.state]} title={CRIT_LABEL[r.state]}>
                      {CRIT_MARK[r.state]}
                    </span>
                    <span className="min-w-0 flex-[1_1_14em] whitespace-pre-wrap [overflow-wrap:anywhere]">{r.text}</span>
                    {/* The title is for the mouse only: the hidden word names the note for a screen reader. */}
                    {r.check !== undefined && (
                      <span className="min-w-0 font-mono text-xs text-muted-foreground" title="Check">
                        <span className="sr-only">Check: </span>
                        {r.check}
                      </span>
                    )}
                    {r.evidence !== undefined && (
                      <span className="min-w-0 whitespace-pre-wrap text-xs text-muted-foreground [overflow-wrap:anywhere]" title="Evidence">
                        <span className="sr-only">Evidence: </span>
                        {r.evidence}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
            {approval.show && (
              <div className={actions}>
                <Button
                  type="button"
                  disabled={busy || approval.disabled}
                  aria-describedby={approval.reasons.length ? 'approve-why' : undefined}
                  // Approved, the buttons go: back to the tab.
                  onClick={(e) => (keepFocus(e.currentTarget, () => document.querySelector<HTMLElement>('.detail [role="tab"][data-state="active"]')), doApprove())}
                >
                  Approve spec
                </Button>
                <Button ref={askBtn} type="button" variant="outline" disabled={busy || asking} onClick={() => (setAsking(true), setSent(false))}>
                  Request changes
                </Button>
                {d.wipWarning && <span className="text-warning" role="status">{d.wipWarning}</span>}
              </div>
            )}
            {approval.show && approval.reasons.length > 0 && (
              <div id="approve-why" className="mt-1 text-xs text-muted-foreground">
                Approval needs:
                <ul className="mt-0.5 list-disc pl-[18px]">
                  {approval.reasons.map((r) => <li key={r}>{r}</li>)}
                </ul>
              </div>
            )}
            {warn && <Notice kind="warning">{warn}</Notice>}
            {approveError && <Notice kind="error">{approveError}</Notice>}
            {sent && <Notice kind="done">Change request sent</Notice>}
            {asking && (
              <RequestChanges
                id={d.id}
                note={note}
                onNote={setNote}
                onDone={() => {
                  closeAsking();
                  setSent(true);
                  onApproved();
                }}
                onCancel={closeAsking}
              />
            )}
          </div>
        )}
        {tab === 'spec' && (
          <div className="mb-2">
            <h4 className={sectionHead}>Spec · {d.specFormat}</h4>
            {d.design?.trim() ? <Clamped text={d.design} lines={DESIGN_LINES} /> : <Nothing>No spec written yet.</Nothing>}
          </div>
        )}
      </TabsContent>
    </>
  );
}

function RequestChanges({ id, note, onNote, onDone, onCancel }: { id: string; note: string; onNote: (note: string) => void; onDone: () => void; onCancel: () => void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const field = useId();
  const discard = useDiscard(note.trim() !== '', onCancel);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const problem = requestChangesProblem(note);
    if (problem) return setError(problem);
    setBusy(true);
    requestChanges(id, note.trim()).then(onDone, (err) => {
      setBusy(false);
      setError(messageOf(err));
    });
  };
  return (
    <form onSubmit={submit} onFocus={discard.onFocus} noValidate aria-busy={busy}>
      <Field>
        <FieldLabel htmlFor={field}>Change request note</FieldLabel>
        <Textarea
          className="field-sizing-fixed resize-y"
          id={field}
          value={note}
          onChange={(e) => (onNote(e.target.value), setError(undefined))}
          rows={4}
          maxLength={NOTE_MAX}
          placeholder="What should change in the spec or the criteria"
          aria-invalid={!!error}
          autoFocus
        />
        {error && <FieldError>{error}</FieldError>}
      </Field>
      <div className={actions}>
        <Button type="submit" disabled={busy}>{busy ? 'Sending…' : 'Submit'}</Button>
        <Button type="button" variant="outline" onClick={discard.leave} disabled={busy}>Cancel</Button>
      </div>
    </form>
  );
}

function ActivityTab({ d, text, onText, onCommented }: { d: Detail; text: string; onText: (text: string) => void; onCommented: () => void }) {
  return (
    <>
      <section className="mb-3" aria-label="Sessions">
        <h4 className={sectionHead}>Sessions</h4>
        {d.sessions.length === 0 ? <Nothing>No sessions recorded.</Nothing> : <SessionTable sessions={d.sessions} />}
      </section>
      <section aria-label="Comments">
        <h4 className={sectionHead}>Comments</h4>
        <AddComment key={d.id} id={d.id} text={text} onText={onText} onAdded={onCommented} />
        {d.comments.length === 0 ? <Nothing>No comments yet.</Nothing> : <CommentTable comments={d.comments} />}
      </section>
    </>
  );
}

/** The Claude Code sessions recorded for the bead. */
function SessionTable({ sessions }: { sessions: Detail['sessions'] }) {
  const [sort, setSort] = useStoredSort(SESSION_TABLE);
  return (
    <DataTable table={SESSION_TABLE} sort={sort} onSort={setSort}>
      {sortTable(SESSION_TABLE, sessions, sort).map((s) => (
        <TableRow key={s.sessionId}>
          <TableCell className="max-w-0 w-full truncate font-mono">{s.sessionId}</TableCell>
          <TableCell className="text-muted-foreground">{localMinute(s.startedAt)}</TableCell>
          <TableCell className={s.endedAt ? 'text-muted-foreground' : 'text-success'}>{sessionState(s)}</TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

function AddComment({ id, text, onText, onAdded }: { id: string; text: string; onText: (text: string) => void; onAdded: () => void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const addBtn = useRef<HTMLButtonElement>(null);
  const field = useId();
  const errId = useId();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const bad = commentProblem(text);
    if (bad) return setError(bad);
    if (addBtn.current) keepFocus(addBtn.current, () => undefined);
    setBusy(true);
    addComment(id, text)
      .then(
        () => {
          onText('');
          onAdded();
        },
        (err) => setError(messageOf(err)),
      )
      .finally(() => setBusy(false));
  };
  return (
    <form onSubmit={submit} noValidate aria-busy={busy} className="mb-2">
      <Field className="mb-2">
        <FieldLabel htmlFor={field}>Comment</FieldLabel>
        <Textarea
          className="field-sizing-fixed resize-y"
          id={field}
          rows={2}
          maxLength={COMMENT_MAX}
          value={text}
          onChange={(e) => (onText(e.target.value), setError(undefined))}
          aria-invalid={!!error}
          aria-describedby={error ? errId : undefined}
        />
        {error && <FieldError id={errId}>{error}</FieldError>}
      </Field>
      <Button ref={addBtn} type="submit" disabled={busy}>
        <PlusIcon aria-hidden="true" />
        {busy ? 'Adding…' : 'Add comment'}
      </Button>
    </form>
  );
}

function CommentTable({ comments }: { comments: Detail['comments'] }) {
  const [sort, setSort] = useStoredSort(COMMENT_TABLE);
  return (
    <DataTable table={COMMENT_TABLE} sort={sort} onSort={setSort} className="[&_td]:align-top">
      {sortTable(COMMENT_TABLE, comments, sort).map((c) => (
        <TableRow key={c.id}>
          <TableCell className="text-muted-foreground whitespace-nowrap">{localMinute(c.created_at)}</TableCell>
          <TableCell className="text-muted-foreground">{c.author}</TableCell>
          <TableCell className="whitespace-pre-wrap [overflow-wrap:anywhere]">{c.text}</TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

const timeOf = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** The session beside the bead's details, with the code of its changes in a second tab. */
function SessionPane({
  d,
  list,
  diff,
  tab,
  onTab,
  onChanged,
  onStarted,
  onExpand,
}: {
  d: Detail;
  list: TerminalList | undefined;
  diff: DiffState;
  tab: SessionTab;
  onTab: (tab: SessionTab) => void;
  onChanged: () => void;
  /** Starting a session opens the panel. */
  onExpand: () => void;
  /** A terminal the server just started: shown at once, before the next fetch of the list. */
  onStarted: (t: TerminalInfo) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string>();
  const [picked, setPicked] = useState<string>();
  const [focusId, setFocusId] = useState<string>();
  const [resumeId, setResumeId] = useState<string>();
  const preparing = usePreparing(busy);
  const resumeField = useId();
  const tabs = useRef<HTMLDivElement>(null);
  const stopBtn = useRef<HTMLButtonElement>(null);
  const aside = useRef<HTMLElement>(null);

  const known = list !== undefined;
  const available = list?.available ?? false;
  const buttons = sessionButtons(d, list?.terminals ?? [], available, list?.reason);
  const stopper = useStopTerminal(buttons.stop, onChanged, setProblem);
  const mine = terminalsOf(list?.terminals ?? [], d.id);
  const active = mine.find((t) => t.id === picked) ?? mine[0];
  const resumeValue = buttons.resume.find((r) => r.sessionId === resumeId)?.sessionId ?? buttons.resume[0]?.sessionId;

  // Release goes back to Backlog: the same verdict as dropping the card there.
  const releaseVerdict = dropVerdict(d, 'backlog', buttons.stop !== undefined);
  const [releasing, setReleasing] = useState(false);
  const [releaseError, setReleaseError] = useState<string>();
  const [releaseWarn, setReleaseWarn] = useState<string>();
  const doRelease = () => {
    setReleasing(true);
    setReleaseError(undefined);
    setReleaseWarn(undefined);
    // A 409 means the bead is no longer in Specify: say so, and refresh to show where it is now.
    releaseBead(d.id)
      .then(
        // Busy until the bead is read in its new stage, where Release is gone: enabled before that, it would take the focus back.
        (r) => setReleaseWarn(r.warning),
        (e) => (setReleaseError(messageOf(e)), setReleasing(false)),
      )
      .then(onChanged);
  };
  useEffect(() => setReleasing(false), [d.stage]);

  const begin = (body: SessionBody) => {
    onExpand();
    setBusy(true);
    setProblem(undefined);
    startSession(d.id, body)
      .then(
        ({ terminal }) => {
          // In the list before `busy` clears, so the Start button does not flash back and invite a 409.
          onStarted(terminal);
          setPicked(terminal.id);
          setFocusId(terminal.id);
          onChanged();
        },
        (e) => setProblem(messageOf(e)),
      )
      .finally(() => setBusy(false));
  };
  // In a narrow window the drawer's body scrolls both tabs, so each gets its place back. Side by side each scrolls itself.
  const places = useRef<Partial<Record<SessionTab, number>>>({});
  const switchTab = (next: SessionTab) => {
    places.current[tab] = aside.current!.parentElement!.scrollTop;
    onTab(next);
  };
  useLayoutEffect(() => {
    const place = places.current[tab];
    if (place !== undefined) aside.current!.parentElement!.scrollTop = place;
  }, [tab]);
  // The diff is drawn when it is first asked for, and then kept behind the session, with what is open in it.
  const [diffSeen, setDiffSeen] = useState(false);
  if (tab === 'diff' && !diffSeen) setDiffSeen(true);
  /** What takes the place of Stop and Release: the first button of the row, else Resume. */
  const nextAction = () => aside.current?.querySelector<HTMLElement>('[data-actions] button:not(:disabled)');
  /** Ctrl+Shift+F6 in the terminal: focus goes to the tab list, else Stop, else the first control of the pane. Disabled ones are skipped. */
  const leaveTerminal = () => {
    firstEnabled<HTMLButtonElement | HTMLSelectElement>([
      tabs.current?.querySelector<HTMLButtonElement>('[data-slot="toggle-group-item"][data-state="on"]'),
      stopBtn.current,
      aside.current?.querySelector<HTMLButtonElement | HTMLSelectElement>('button:not(:disabled), select:not(:disabled)'),
    ])?.focus();
  };

  return (
    <aside ref={aside} aria-label="Session and diff" className="session bg-muted text-sm">
      <Tabs value={tab} onValueChange={(v) => switchTab(v as SessionTab)} className="min-h-0 flex-1 gap-0">
        <div className="sessiontabs border-b bg-muted">
          <TabsList variant="line" aria-label="Session and diff" className="justify-start py-0">
            {SESSION_TABS.map(([k, label]) => (
              // A press on Session goes on into a live terminal. The arrow keys only show the tab.
              <TabsTrigger key={k} value={k} className={TAB} onClick={() => k === 'session' && buttons.stop && aside.current?.querySelector<HTMLElement>('.xterm textarea')?.focus()}>
                {label}
                {k === 'session' && d.needsYou && <Pill variant="warning-solid" className="font-semibold">needs you</Pill>}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {/* Both stay mounted once shown: the terminal keeps its socket, screen and size behind the diff. */}
        <TabsContent value="session" forceMount tabIndex={-1} className="sessiontab">
          {(!known || buttons.fallback !== undefined) && <CopyCommand command={d.command} reason={known ? buttons.fallback : undefined} />}
          {known && liveElsewhere(d, list.terminals, d.id) && <Notice>The tracker lists a live session for this bead that is not in this cockpit.</Notice>}
          {(d.stage === 'specify' || (known && available)) && (
            <div className={actions} data-actions>
              {buttons.specify && (
                <Button type="button" disabled={busy} onClick={() => begin({ mode: 'specify' })}>Start specifying</Button>
              )}
              {buttons.start && (
                <Button type="button" variant={buttons.specify ? 'outline' : 'default'} disabled={busy} onClick={() => begin({ mode: 'work' })}>
                  Start session
                </Button>
              )}
              {buttons.stop && (
                <Button ref={stopBtn} type="button" variant="outline" disabled={stopper.busy} onClick={(e) => (keepFocus(e.currentTarget, nextAction), stopper.stop(buttons.stop!))}>
                  {stopper.busy ? 'Stopping…' : 'Stop'}
                </Button>
              )}
              {d.stage === 'specify' && (
                <Button type="button" variant="outline" disabled={busy || releasing || !known || !releaseVerdict.ok} onClick={(e) => (keepFocus(e.currentTarget, nextAction), doRelease())}>
                  {releasing ? 'Releasing…' : 'Release'}
                </Button>
              )}
              {preparing && (
                <span className="text-muted-foreground" role="status">
                  Preparing sessions…
                </span>
              )}
              {stopper.note && (
                <span className="text-warning" role="status">
                  {stopper.note}
                </span>
              )}
              {d.stage === 'specify' && (!known ? <span className="text-muted-foreground">Checking…</span> : !releaseVerdict.ok && releaseVerdict.reason && <span className="text-muted-foreground">{releaseVerdict.reason}</span>)}
            </div>
          )}
          {/* Outside the row: after a release the bead is in Backlog. */}
          {releaseError && <Notice kind="error">{releaseError}</Notice>}
          {releaseWarn && <Notice kind="warning">{releaseWarn}</Notice>}
          {known && available && (
            <>
              {buttons.resume.length > 0 && resumeValue && (
                <Field orientation="horizontal" className={actions} data-actions>
                  <FieldLabel className="flex-none!" htmlFor={resumeField}>Resume</FieldLabel>
                  <NativeSelect className="min-w-0 max-w-full" id={resumeField} value={resumeValue} onChange={(e) => setResumeId(e.target.value)}>
                    {buttons.resume.map((r) => (
                      <NativeSelectOption key={r.sessionId} value={r.sessionId}>{r.label}</NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <Button type="button" variant="outline" disabled={busy} onClick={() => begin({ mode: 'resume', sessionId: resumeValue })}>
                    Resume
                  </Button>
                </Field>
              )}
              {problem && <Notice kind="error">{problem}</Notice>}
              {mine.length > 1 && (
                <ToggleGroup ref={tabs} type="single" variant="outline" size="sm" className="mb-2 flex-wrap" aria-label="Terminals of this bead" value={active?.id} onValueChange={(v) => v && setPicked(v)}>
                  {mine.map((t) => (
                    <ToggleGroupItem key={t.id} value={t.id} className={CHOICE}>
                      {t.mode} {timeOf(t.startedAt)}
                      {t.exited ? ' (ended)' : ''}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              )}
              {active ? (
                <TerminalBoundary command={d.command}>
                  <Suspense fallback={<Loading>Loading terminal…</Loading>}>
                    <TerminalPane
                      key={active.id}
                      terminalId={active.id}
                      label={`Terminal for ${d.id}`}
                      focus={focusId === active.id}
                      onEnded={onChanged}
                      onLeave={leaveTerminal}
                    />
                  </Suspense>
                </TerminalBoundary>
              ) : (
                <Nothing>No terminal open for this bead.</Nothing>
              )}
            </>
          )}
        </TabsContent>
        <TabsContent value="diff" forceMount tabIndex={-1} className="difftab bg-background">
          {diffSeen && <DiffTab diff={diff} />}
        </TabsContent>
      </Tabs>
    </aside>
  );
}
