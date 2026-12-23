import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PlusIcon } from 'lucide-react';
import type { Epic } from '../../../src/cockpit/model.ts';
import { addToQueue, getEpics, getQueue, placeBeads } from '../api.ts';
import { cn } from 'cn';
import { AddBeads } from '../components/AddBeads.tsx';
import { ChatButton } from '../components/ChatButton.tsx';
import { ContainerActions } from '../components/ContainerActions.tsx';
import { useEdit } from '../components/useEdit.tsx';
import { BeadHover } from '../components/BeadHover.tsx';
import { BeadLink } from '../components/BeadLink.tsx';
import { EpicDot, EpicEdge } from '../components/EpicDot.tsx';
import { DataTable } from '../components/DataTable.tsx';
import { EpicTree } from '../components/EpicTree.tsx';
import { Loading, Nothing, Notice } from '../components/Notice.tsx';
import { ShortDate } from '../components/ShortDate.tsx';
import { ProgressBar } from '../components/ProgressBar.tsx';
import { Pill, PriorityPill, StatusPill } from '../components/Pill.tsx';
import { Badge } from '../components/ui/badge.tsx';
import { Button } from '../components/ui/button.tsx';
import { Card } from '../components/ui/card.tsx';
import { Checkbox } from '../components/ui/checkbox.tsx';
import { Label } from '../components/ui/label.tsx';
import { TableCell, TableRow } from '../components/ui/table.tsx';
import { ToggleGroup, ToggleGroupItem } from '../components/ui/toggle-group.tsx';
import { notifyChanged, useOnChanged } from '../changes.ts';
import { canSelectChild, selectionNumber, toggleSelection } from '../lib/queue.ts';
import type { ChatProps } from '../lib/chat.ts';
import { containerFacts, takenOutText } from '../lib/containers.ts';
import { keepFocus } from '../keepFocus.ts';
import { stageLabel } from '../lib/format.ts';
import { CHOICE, PILL_WRAPS, TITLE_GIVES } from '../lib/look.ts';
import { epicHref, parseRoute, viewHref } from '../lib/route.ts';
import { dropBead, useCurrentRoute } from '../useRoute.ts';
import { DONE_PART, STATE_STRIPS, epicEmptyText, epicProgress } from '../lib/progress.ts';
import { epicSegments, type SegmentKey } from '../lib/views.ts';
import { ViewControls } from '../components/ViewControls.tsx';
import { isFiltering, shownEpics, type SortKey } from '../lib/filter.ts';
import { EPIC_SORT_KEYS, epicTable } from '../lib/tables.ts';
import { EPIC_SHOWS, EPIC_SHOW_KEY, EPIC_SHOW_LABELS, type EpicShow } from '../lib/tree.ts';
import { useStay } from '../useStay.ts';
import { useStoredChoice, useStoredView } from '../useStoredView.ts';
import { useApi } from '../useApi.ts';
import { usePoll } from '../usePoll.ts';

const POLL_MS = 15_000;

const qpick = 'inline-flex items-center gap-1 font-mono text-xs font-normal text-muted-foreground';

const LEGEND: [SegmentKey, string][] = [
  ['closed', 'closed'],
  ['inProgress', 'in progress'],
  ['ready', 'ready'],
  ['blocked', 'blocked'],
  ['other', 'other'],
];

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

function Progress({ epic }: { epic: Epic }) {
  const strips = epicSegments(epic).flatMap((s) => (s.key === 'closed' ? [] : [{ key: s.key, look: STATE_STRIPS[s.key], share: s.pct }]));
  return <ProgressBar name={`Progress of ${epic.title}`} percent={epicProgress(epic)} empty={epicEmptyText(epic)} strips={strips} />;
}

/** How many of the epic's beads are in each state, in the order of the bar. */
const stateCounts = (epic: Epic): Record<SegmentKey, number> => ({ ...epic.counts, other: epicSegments(epic).find((s) => s.key === 'other')?.n ?? 0 });

function Summary({ epic }: { epic: Epic }) {
  if (epic.total === 0) return null;
  const c = stateCounts(epic);
  return (
    <div className="text-muted-foreground text-xs">
      {c.closed}/{epic.total} closed · {c.inProgress} in progress · <span className="text-success">{c.ready} ready</span> ·{' '}
      <span className="text-destructive">{c.blocked} blocked</span>
      {c.other > 0 && <> · {c.other} other</>}
    </div>
  );
}

const noBeads = (epic: Epic): string => `${epic.subEpics > 0 ? `${epicEmptyText(epic)}: the epics under it hold the work.` : 'No children yet.'} Add some with Add beads, or pick this epic as the parent in New bead.`;

/** Another epic of this page, by its id. */
function EpicLink({ id }: { id: string }) {
  const route = useCurrentRoute();
  return (
    <BeadHover id={id} named>
      <Badge asChild variant="outline" className="h-auto rounded-md bg-background font-mono text-xs hover:border-ring">
        <a href={epicHref(route, id)}>{id}</a>
      </Badge>
    </BeadHover>
  );
}

type P = {
  selected?: string;
  onError: (e: unknown) => void;
  /** The Edit form holds unsaved text. */
  onDirty: (dirty: boolean) => void;
  /** What a delete did not finish. */
  onWarning: (text: string | undefined) => void;
  /** Open New epic; focus comes back to the button. */
  onNew: (opener: HTMLElement) => void;
} & ChatProps;

export function EpicsView({ selected, onError, liveChats, onOpenChat, onDirty, onWarning, onNew }: P) {
  const route = useCurrentRoute();
  const { data, reload: reloadEpics } = useApi(getEpics, 'epics', onError);
  const { data: queueState, reload: reloadQueue } = useApi(getQueue, 'queue', onError);
  const reload = useCallback(() => {
    reloadEpics();
    reloadQueue();
  }, [reloadEpics, reloadQueue]);
  usePoll(reload, POLL_MS);
  useOnChanged(reload);
  const queue = useMemo(() => queueState?.ids ?? [], [queueState]);
  const queued = useMemo(() => new Set(queue), [queue]);
  // The children ticked to queue, in the order they were ticked: that is the order they are queued in.
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'status' | 'alert'; text: string }>();
  const stay = useStay();
  const newBtn = useRef<HTMLButtonElement>(null);
  const edit = useEdit({ onSaved: notifyChanged, onDirty, onError, fallback: () => newBtn.current });
  const [stored, setView, clearView] = useStoredView('cockpit.epics.view', EPIC_SORT_KEYS);
  const [show, setShow] = useStoredChoice(EPIC_SHOW_KEY, EPIC_SHOWS);
  // A stored value that no longer exists is ignored here and gone from storage on the next change.
  // The one on the page stays in the list when it is closed, with its Reopen.
  const keep = selected ?? stay.id();
  const now = useMemo(() => (data ? shownEpics(data, stored, queue, keep) : undefined), [data, stored, queue, keep]);
  const view = now?.view ?? stored;
  const shown = now?.epics;
  const table = useMemo(() => epicTable(queue), [queue]);
  const filtering = isFiltering(view);
  const epic = shown && stay.pick(shown, selected);
  const counts = epic && stateCounts(epic);
  const subEpics = useMemo(() => (data ?? []).filter((e) => epic && e.parent === epic.id), [data, epic]);
  /** The one Add beads was opened on. The page may show another one by the time it is answered. */
  const [adding, setAdding] = useState<{ id: string; title: string }>();
  const addBtn = useRef<HTMLButtonElement>(null);
  // A tick and a message belong to one epic: another epic starts with none.
  useEffect(() => {
    setPicked([]);
    setMsg(undefined);
  }, [epic?.id]);
  // A child that can no longer be queued (claimed, queued from the Board) loses its tick.
  const pickable = useMemo(() => new Set((epic?.children ?? []).filter((c) => canSelectChild(c, queued)).map((c) => c.id)), [epic, queued]);
  const sel = picked.filter((id) => pickable.has(id));
  const queueSelected = () => {
    if (busy || sel.length === 0) return;
    setBusy(true);
    setMsg(undefined);
    addToQueue(sel)
      .then(
        () => {
          setPicked([]);
          setMsg({ kind: 'status', text: `Queued ${sel.length} bead${sel.length === 1 ? '' : 's'}. They start by themselves when there is room.` });
        },
        (err) => setMsg({ kind: 'alert', text: messageOf(err) }),
      )
      .finally(() => {
        setBusy(false);
        notifyChanged();
        reload();
      });
  };

  /** Then the next row's Remove has the focus, else the one before it, else Add beads. */
  const takeOut = (id: string, type: string, pressed: HTMLElement) => {
    const row = pressed.closest('tr');
    const near = (row?.nextElementSibling ?? row?.previousElementSibling)?.querySelector<HTMLElement>('button[aria-label^="Remove "]');
    keepFocus(pressed, () => (near ? (near.matches(':disabled') ? undefined : near) : addBtn.current));
    setBusy(true);
    setMsg(undefined);
    placeBeads('epic', [id], null, { [id]: epic!.id })
      .then(() => setMsg({ kind: 'status', text: takenOutText('epic', id, type) }), (err) => setMsg({ kind: 'alert', text: messageOf(err) }))
      .finally(() => {
        setBusy(false);
        notifyChanged();
      });
  };

  return (
    <section aria-label="Epics" aria-busy={!data}>
      <h2 className="mb-1 text-lg font-semibold">Epics</h2>
      <p className="mb-3.5 text-muted-foreground">
        Each epic is a bead of type <span className="font-mono">epic</span>; its children carry the work, most urgent first until you sort them. A <span className="font-mono">blocks</span> link
        makes one bead wait for another, and <span className="font-mono">bd ready</span> lists those that wait for nothing.
      </p>
      <Button ref={newBtn} type="button" className="mb-3.5" aria-haspopup="dialog" onClick={(e) => onNew(e.currentTarget)}>
        <PlusIcon aria-hidden="true" />
        New epic
      </Button>
      {!data && <Loading />}
      {data && data.length === 0 && <Nothing page>No epics yet. Make one with New epic.</Nothing>}
      {now && data && data.length > 0 && (
        <ViewControls view={view} options={now.options} onChange={setView} onClear={clearView} sortKeys={EPIC_SORT_KEYS} showHideEmpty />
      )}
      {shown && data && data.length > 0 && shown.length === 0 && <Nothing page>{filtering ? 'No epics have children that match the filters.' : 'Every epic is closed. Untick Hide closed to see them.'}</Nothing>}
      {shown && epic && (
        <div className="epics">
          <nav className="elist" aria-label="Epic list">
            {filtering && <p className="text-xs text-muted-foreground">Counts are for the whole epic.</p>}
            {shown.map((e) => (
              <div key={e.id} className="cardwrap mb-2">
                <BeadHover id={e.id} named>
                  <a className="block rounded-lg text-inherit no-underline focus-visible:outline-2 focus-visible:outline-ring" href={epicHref(route, e.id)} aria-current={e.id === epic.id ? 'true' : undefined}>
                    <Card size="sm" className={cn('relative gap-0.5 py-2.5 pr-3 pl-4 hover:ring-foreground/25', e.id === epic.id && 'ring-2 ring-primary hover:ring-primary')}>
                      <EpicEdge epic={e} />
                      <div className="flex items-center gap-1 font-mono text-xs text-muted-foreground">
                        {e.id} · <PriorityPill priority={e.priority} />
                        {e.status === 'closed' && <Pill>closed</Pill>}
                      </div>
                      <b>{e.title}</b>
                      <Progress epic={e} />
                      <Summary epic={e} />
                    </Card>
                  </a>
                </BeadHover>
                {/* Beside the link, not in it: a button inside a link is no valid control. */}
                {/* A closed epic starts no chat; one still live can be stopped. */}
                {(e.status !== 'closed' || liveChats.has(e.id)) && (
                  <ChatButton id={e.id} live={liveChats.has(e.id)} onOpen={() => onOpenChat({ kind: 'epic', scope: e.id, title: e.title })} />
                )}
              </div>
            ))}
          </nav>
          <Card className="min-w-0 gap-0 px-3.5 py-3">
            <div className="flex flex-wrap items-center gap-1">
              <EpicDot epic={epic} />
              <BeadLink id={epic.id} />
              <PriorityPill priority={epic.priority} />
              {epic.status === 'closed' && <Pill>closed</Pill>}
            </div>
            <h3 className="mt-1.5 mb-0.5 text-base font-semibold">{epic.title}</h3>
            {(epic.parent || subEpics.length > 0) && (
              <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                {epic.parent && <>Under <EpicLink id={epic.parent} /></>}
                {subEpics.length > 0 && <>Epics under it {subEpics.map((e) => <EpicLink key={e.id} id={e.id} />)}</>}
              </div>
            )}
            <div className="my-2 flex flex-wrap items-center gap-2" key={epic.id}>
              {epic.status !== 'closed' && edit.button(epic.id)}
              {edit.notice(epic.id)}
              <ContainerActions
                id={epic.id}
                facts={containerFacts({ type: 'epic', status: epic.status, children: epic.total + epic.subEpics }, liveChats.has(epic.id))}
                onChanged={notifyChanged}
                afterDelete={() => newBtn.current}
                onDeleted={(warning) => {
                  onWarning(warning);
                  dropBead(epic.id);
                  location.hash = viewHref(parseRoute(location.hash), 'epics');
                  notifyChanged();
                }}
              />
            </div>
            {/* An epic with no beads says so below. */}
            {epic.total > 0 && (
              <>
                <Progress epic={epic} />
                <div className="mb-2.5 flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-muted-foreground">
                  {LEGEND.map(([k, label]) => (
                    <span key={k} className="inline-flex items-center gap-1">
                      <i aria-hidden="true" className={cn('inline-block w-2.5 forced-color-adjust-none', k === 'closed' ? cn('rounded-xs', DONE_PART) : STATE_STRIPS[k])} />
                      {k === 'closed' ? `${counts![k]}/${epic.total}` : counts![k]} {label}
                    </span>
                  ))}
                </div>
              </>
            )}
            {filtering && epic.total > 0 && (
              <p className="text-xs text-muted-foreground">
                Counts and progress are for the whole epic.
                {show === 'list' && epic.total > epic.children.length && <> Showing {epic.children.length} of {epic.total} children.</>}
              </p>
            )}
            <div className="my-2 flex flex-wrap items-center gap-2.5">
              {show === 'list' && epic.children.length > 0 && (
                <Button type="button" disabled={busy || sel.length === 0 || queueState?.available === false} onClick={queueSelected}>
                  Queue selected ({sel.length})
                </Button>
              )}
              {epic.status !== 'closed' && (
                <Button ref={addBtn} type="button" variant="outline" aria-haspopup="dialog" onClick={() => setAdding({ id: epic.id, title: epic.title })}>
                  <PlusIcon aria-hidden="true" />
                  Add beads
                </Button>
              )}
              {show === 'list' && epic.children.length > 0 && <span className="text-muted-foreground text-xs">{queueState?.available === false ? queueState.reason : 'Tick Backlog children in the order they should start.'}</span>}
              <ToggleGroup type="single" variant="outline" size="sm" spacing={1} className="ml-auto" aria-label="Show the beads as" value={show} onValueChange={(v) => v && setShow(v as EpicShow)}>
                {EPIC_SHOWS.map((k) => (
                  <ToggleGroupItem key={k} value={k} className={CHOICE}>
                    {EPIC_SHOW_LABELS[k]}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>
            {msg && <Notice kind={msg.kind === 'alert' ? 'error' : 'done'}>{msg.text}</Notice>}
            {show === 'tree' ? (
              <>
                {epic.total === 0 && <Nothing>{noBeads(epic)}</Nothing>}
                <EpicTree key={epic.id} id={epic.id} title={epic.title} view={view} onError={onError} />
              </>
            ) : epic.children.length === 0 && epic.total > 0 ? (
              <Nothing>{filtering ? 'No children match the filters.' : 'All children are closed.'}</Nothing>
            ) : epic.children.length === 0 ? (
              <Nothing>{noBeads(epic)}</Nothing>
            ) : (
              <DataTable table={table} sort={{ by: view.sort, dir: view.dir }} onSort={(n) => setView({ ...view, sort: n.by as SortKey, dir: n.dir })} className="[&_td]:align-top">
                {epic.children.map((c) => (
                  <TableRow key={c.id} data-state={route.beadId === c.id ? 'selected' : undefined}>
                    <TableCell className="whitespace-nowrap">
                      {pickable.has(c.id) ? (
                        <Label className={qpick}>
                          <Checkbox
                            aria-label={`Queue ${c.id}`}
                            checked={sel.includes(c.id)}
                            disabled={busy}
                            onCheckedChange={() => setPicked((p) => toggleSelection(p.filter((id) => pickable.has(id)), c.id))}
                          />
                          {selectionNumber(sel, c.id) ?? ''}
                        </Label>
                      ) : queued.has(c.id) && c.stage === 'backlog' ? (
                        <span className={qpick} title="Place in the queue"><span className="sr-only">queued </span>#{queue.indexOf(c.id) + 1}</span>
                      ) : null}
                    </TableCell>
                    <TableCell><BeadLink id={c.id} row /></TableCell>
                    <TableCell><PriorityPill priority={c.priority} /></TableCell>
                    <TableCell className="whitespace-normal"><BeadHover id={c.id}><div className={TITLE_GIVES}>{c.title}</div></BeadHover></TableCell>
                    <TableCell><Pill>{c.type}</Pill></TableCell>
                    <TableCell className={PILL_WRAPS}><StatusPill card={c} /></TableCell>
                    <TableCell className="whitespace-nowrap">{stageLabel(c.stage)}</TableCell>
                    <TableCell className="@max-[900px]:whitespace-normal"><ShortDate iso={c.createdAt} /></TableCell>
                    {/* Before Blocked by, the one column that a narrow table may cut. */}
                    <TableCell>
                      <Button type="button" variant="outline" size="xs" className="-my-0.5 @max-[900px]:px-1" disabled={busy} onClick={(e) => takeOut(c.id, c.type, e.currentTarget)} aria-label={`Remove ${c.id} from the epic`}>
                        Remove
                      </Button>
                    </TableCell>
                    <TableCell>
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {c.blockedBy.length ? c.blockedBy.map((x) => <BeadLink key={x} id={x} />) : <span className="text-xs text-muted-foreground">—</span>}
                      </span>
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
            )}
          </Card>
        </div>
      )}
      {adding && <AddBeads kind="epic" {...adding} focusBack={() => addBtn.current ?? newBtn.current} onClose={() => setAdding(undefined)} onError={onError} />}
      {edit.form}
    </section>
  );
}
