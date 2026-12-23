import { useCallback, useEffect, useMemo, useState } from 'react';
import type { Epic } from '../../../src/cockpit/model.ts';
import { addToQueue, getEpics, getQueue } from '../api.ts';
import { cn } from 'cn';
import { ChatButton } from '../components/ChatButton.tsx';
import { BeadLink } from '../components/BeadLink.tsx';
import { DataTable } from '../components/DataTable.tsx';
import { Loading, Nothing, Notice } from '../components/Notice.tsx';
import { ShortDate } from '../components/ShortDate.tsx';
import { ProgressBar } from '../components/ProgressBar.tsx';
import { Pill, PriorityPill, StatusPill } from '../components/Pill.tsx';
import { Button } from '../components/ui/button.tsx';
import { Card } from '../components/ui/card.tsx';
import { Checkbox } from '../components/ui/checkbox.tsx';
import { Label } from '../components/ui/label.tsx';
import { TableCell, TableRow } from '../components/ui/table.tsx';
import { notifyChanged, useOnChanged } from '../changes.ts';
import { canSelectChild, selectionNumber, toggleSelection } from '../lib/queue.ts';
import type { ChatProps } from '../lib/chat.ts';
import { stageLabel } from '../lib/format.ts';
import { PILL_WRAPS, TITLE_GIVES } from '../lib/look.ts';
import { epicHref } from '../lib/route.ts';
import { useCurrentRoute } from '../useRoute.ts';
import { epicColour } from '../lib/lanes.ts';
import { DONE_PART, STATE_STRIPS, epicEmptyText, epicProgress } from '../lib/progress.ts';
import { epicSegments, selectedEpic, type SegmentKey } from '../lib/views.ts';
import { ViewControls } from '../components/ViewControls.tsx';
import { isFiltering, shownEpics, type SortKey } from '../lib/filter.ts';
import { EPIC_SORT_KEYS, epicTable } from '../lib/tables.ts';
import { useStoredView } from '../useStoredView.ts';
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

export function EpicsView({ selected, onError, liveChats, onOpenChat }: { selected?: string; onError: (e: unknown) => void } & ChatProps) {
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
  const [stored, setView, clearView] = useStoredView('cockpit.epics.view', EPIC_SORT_KEYS);
  // A stored value that no longer exists is ignored here and gone from storage on the next change.
  const now = useMemo(() => (data ? shownEpics(data, stored, queue) : undefined), [data, stored, queue]);
  const view = now?.view ?? stored;
  const shown = now?.epics;
  const table = useMemo(() => epicTable(queue), [queue]);
  const filtering = isFiltering(view);
  const epic = shown && selectedEpic(shown, selected);
  const counts = epic && stateCounts(epic);
  // A tick belongs to one epic: another epic starts with none.
  useEffect(() => setPicked([]), [epic?.id]);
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

  return (
    <section aria-label="Epics" aria-busy={!data}>
      <h2 className="mb-1 text-lg font-semibold">Epics</h2>
      <p className="mb-3.5 text-muted-foreground">
        Each epic is a bead of type <span className="font-mono">epic</span>; its children carry the work, most urgent first until you sort them. A <span className="font-mono">blocks</span> link
        makes one bead wait for another, and <span className="font-mono">bd ready</span> lists those that wait for nothing.
      </p>
      {!data && <Loading />}
      {data && data.length === 0 && <Nothing page>No open epics. Create one with + New bead, type epic.</Nothing>}
      {now && data && data.length > 0 && (
        <ViewControls view={view} options={now.options} onChange={setView} onClear={clearView} sortKeys={EPIC_SORT_KEYS} showHideEmpty />
      )}
      {shown && data && data.length > 0 && shown.length === 0 && <Nothing page>No epics have children that match the filters.</Nothing>}
      {shown && epic && (
        <div className="epics">
          <nav className="elist" aria-label="Epic list">
            {filtering && <p className="text-xs text-muted-foreground">Counts are for the whole epic.</p>}
            {shown.map((e) => (
              <div key={e.id} className="cardwrap mb-2">
                <a className="block rounded-lg text-inherit no-underline focus-visible:outline-2 focus-visible:outline-ring" href={epicHref(route, e.id)} aria-current={e.id === epic.id ? 'true' : undefined}>
                  <Card size="sm" className={cn('gap-0.5 border-l-4 px-3 py-2.5 hover:ring-foreground/25', e.id === epic.id && 'ring-2 ring-primary hover:ring-primary')} style={{ borderLeftColor: epicColour(e.id) }}>
                    <div className="flex items-center gap-1 font-mono text-xs text-muted-foreground">
                      {e.id} · <PriorityPill priority={e.priority} />
                    </div>
                    <b>{e.title}</b>
                    <Progress epic={e} />
                    <Summary epic={e} />
                  </Card>
                </a>
                {/* Beside the link, not in it: a button inside a link is no valid control. */}
                <ChatButton id={e.id} live={liveChats.has(e.id)} onOpen={() => onOpenChat({ kind: 'epic', scope: e.id, title: e.title })} />
              </div>
            ))}
          </nav>
          <Card className="min-w-0 gap-0 px-3.5 py-3">
            <div className="flex flex-wrap items-center gap-1">
              <span aria-hidden="true" className="inline-block size-2.5 rounded-full" style={{ background: epicColour(epic.id) }} />
              <Pill variant="secondary" className="font-mono">{epic.id}</Pill>
              <PriorityPill priority={epic.priority} />
            </div>
            <h3 className="mt-1.5 mb-0.5 text-base font-semibold">{epic.title}</h3>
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
                {epic.total > epic.children.length && <> Showing {epic.children.length} of {epic.total} children.</>}
              </p>
            )}
            {epic.children.length === 0 && epic.total > 0 ? (
              <Nothing>{filtering ? 'No children match the filters.' : 'All children are closed.'}</Nothing>
            ) : epic.children.length === 0 ? (
              <Nothing>{epic.subEpics > 0 ? `${epicEmptyText(epic)}: the epics under it hold the work.` : 'No children yet.'} Create one with + New bead and pick this epic as the parent.</Nothing>
            ) : (
              <>
              <div className="my-2 flex items-center gap-2.5">
                <Button type="button" disabled={busy || sel.length === 0 || queueState?.available === false} onClick={queueSelected}>
                  Queue selected ({sel.length})
                </Button>
                {queueState?.available === false ? (
                  <span className="text-muted-foreground text-xs">{queueState.reason}</span>
                ) : (
                  <span className="text-muted-foreground text-xs">Tick Backlog children in the order they should start.</span>
                )}
              </div>
              {msg && (
                <Notice kind={msg.kind === 'alert' ? 'error' : 'done'}>{msg.text}</Notice>
              )}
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
                    <TableCell className="whitespace-normal"><div className={TITLE_GIVES}>{c.title}</div></TableCell>
                    <TableCell><Pill>{c.type}</Pill></TableCell>
                    <TableCell className={PILL_WRAPS}><StatusPill card={c} /></TableCell>
                    <TableCell className="whitespace-nowrap">{stageLabel(c.stage)}</TableCell>
                    <TableCell className="@max-[800px]:whitespace-normal"><ShortDate iso={c.createdAt} /></TableCell>
                    <TableCell>
                      <span className="inline-flex flex-wrap items-center gap-1">
                        {c.blockedBy.length ? c.blockedBy.map((x) => <BeadLink key={x} id={x} />) : <span className="text-xs text-muted-foreground">—</span>}
                      </span>
                    </TableCell>
                  </TableRow>
                ))}
              </DataTable>
              </>
            )}
          </Card>
        </div>
      )}
    </section>
  );
}
