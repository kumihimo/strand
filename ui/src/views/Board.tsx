import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent, type ReactNode } from 'react';
import { ArrowDownIcon, ArrowUpIcon, FlagIcon } from 'lucide-react';
import type { TerminalInfo } from '../../../src/host/terminal-api.ts';
import { move } from '../../../src/core/queue.ts';
import { ApiError, addToQueue, getBoard, getQueue, releaseBead, removeFromQueue, setQueueOrder, startSession, type TerminalList } from '../api.ts';
import { cn } from 'cn';
import { Card } from '../components/Card.tsx';
import { IconButton } from '../components/IconButton.tsx';
import { PrButton } from '../components/PrButton.tsx';
import { Dot } from '../components/SessionLight.tsx';
import { Button } from '../components/ui/button.tsx';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.tsx';
import { COLUMNS } from '../lib/detail.ts';
import { SESSION_LEGEND, wipState, type ColumnKey } from '../lib/format.ts';
import { keepFocus } from '../keepFocus.ts';
import { moveBy } from '../lib/queue.ts';
import { boardColumns, optionsFrom, pruneView } from '../lib/filter.ts';
import { milestoneLanes } from '../lib/lanes.ts';
import { dueText } from '../lib/milestones.ts';
import type { BeadCard } from '../../../src/cockpit/model.ts';
import { openBead } from '../useRoute.ts';
import { BEAD_DRAG_TYPE, dropVerdict, hasBeadDrag } from '../lib/views.ts';
import { ViewControls } from '../components/ViewControls.tsx';
import { useStoredView } from '../useStoredView.ts';
import { useApi } from '../useApi.ts';
import { usePoll } from '../usePoll.ts';
import { notifyChanged, useOnChanged } from '../changes.ts';
import { liveBeadIds } from '../lib/terminal.ts';

/** Matches the server's 15 s cache TTL. */
const POLL_MS = 15_000;
/** How long the reason stays on a column after a refused drop. */
const REFUSED_MS = 4_000;
/** How long a server refusal stays on a column. */
const ALERT_MS = 8_000;

type P = {
  /** The bead in the drawer: its card is marked. */
  selected?: string;
  onError: (e: unknown) => void;
  /** The terminal list. App fetches it with its own poll, so the unload guard works on every view. */
  terminals: TerminalList | undefined;
  onTerminalsChanged: () => void;
  onTerminalStarted: (t: TerminalInfo) => void;
  /** A session started: open the panel so the terminal can be seen. */
  onExpandForSession: () => void;
};

/** A message on a column: `status` is a reason (polite), `alert` is a server refusal. */
type Note = { stage: ColumnKey; kind: 'status' | 'alert'; text: string };

const messageOf = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

/**
 * Put focus in the bead's terminal once the detail has mounted it (the pane loads lazily, so it is not there yet).
 * Gives up after 3 s, and at once if the user focuses a field or a button meanwhile (a late match must not
 * take focus from something they started to use). Returns the way to stop looking.
 */
/** A column's outline while a card is dragged over it; ring for a valid drop, border for a refused one. */
const DROP = 'rounded-lg outline-2 outline-offset-2 outline-dashed';

export function focusTerminalOf(beadId: string, onGiveUp?: () => void): () => void {
  const selector = `.session [aria-label="Terminal for ${CSS.escape(beadId)}"] textarea`;
  let tries = 0;
  const stop = () => {
    clearInterval(timer);
    document.removeEventListener('focusin', onFocusIn);
  };
  const onFocusIn = (e: FocusEvent) => {
    const t = e.target;
    if (t instanceof Element && t.matches('input, textarea, select, button') && !t.closest('.termhost')) stop();
  };
  const timer = setInterval(() => {
    const el = document.querySelector<HTMLElement>(selector);
    if (el) {
      el.focus();
      el.closest('.termhost')?.scrollIntoView({ block: 'end' });
      return stop();
    }
    if (++tries >= 30) {
      stop();
      onGiveUp?.();
    }
  }, 100);
  document.addEventListener('focusin', onFocusIn);
  return stop;
}

export function Board({ selected, onError, terminals, onTerminalsChanged, onTerminalStarted, onExpandForSession }: P) {
  const { data, reload: reloadBoard } = useApi(getBoard, 'board', onError);
  const { data: queueState, reload: reloadQueue } = useApi(getQueue, 'queue', onError);
  const reload = useCallback(() => {
    reloadBoard();
    reloadQueue();
  }, [reloadBoard, reloadQueue]);
  usePoll(reload, POLL_MS);
  useOnChanged(reload);
  const queue = useMemo(() => queueState?.ids ?? [], [queueState]);
  const queued = useMemo(() => new Set(queue), [queue]);
  const live = useMemo(() => liveBeadIds(terminals?.terminals ?? []), [terminals]);
  const [stored, setView, clearView] = useStoredView('cockpit.board.view');
  const options = useMemo(() => optionsFrom(data?.cards ?? [], data?.milestones ?? []), [data]);
  // A stored value that no longer exists is ignored here and gone from storage on the next change.
  const view = useMemo(() => (data ? pruneView(stored, options) : stored), [data, stored, options]);
  const cols = useMemo(() => new Map(boardColumns(data?.cards ?? [], view, queue).map((c) => [c.stage, c])), [data, view, queue]);
  const lanes = useMemo(
    () => (view.groupByMilestone ? milestoneLanes(data?.cards ?? [], data?.milestones ?? [], view, queue) : undefined),
    [data, view, queue],
  );
  /** The column a card shows in: Queued for a queued Backlog card, else its stage. */
  const columnOf = useCallback((c: { id: string; stage: ColumnKey }): ColumnKey => (c.stage === 'backlog' && queued.has(c.id) ? 'queued' : c.stage), [queued]);
  const cards = useMemo(() => new Map((data?.cards ?? []).map((c) => [c.id, c])), [data]);

  // Drag state. The refs hold the same values for the handlers that run in the middle of an event.
  const [drag, setDrag] = useState<{ id: string; stage: ColumnKey }>();
  const [over, setOver] = useState<ColumnKey>();
  const [note, setNote] = useState<Note>();
  const [busy, setBusy] = useState(false);
  const dragRef = useRef(drag);
  const overRef = useRef(over);
  const busyRef = useRef(false);
  const noteTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stopFocus = useRef<() => void>(undefined);

  const clearDrag = useCallback(() => {
    dragRef.current = undefined;
    overRef.current = undefined;
    setDrag(undefined);
    setOver(undefined);
  }, []);
  const flash = useCallback((n: Note, ms: number) => {
    clearTimeout(noteTimer.current);
    setNote(n);
    noteTimer.current = setTimeout(() => setNote(undefined), ms);
  }, []);
  useEffect(
    () => () => {
      clearTimeout(noteTimer.current);
      stopFocus.current?.();
    },
    [],
  );
  // A refresh can move the card being dragged to another column: the element is gone and its dragend never comes.
  useEffect(() => {
    const c = drag && cards.get(drag.id);
    if (drag && (!c || columnOf(c) !== drag.stage)) clearDrag();
  }, [cards, drag, clearDrag, columnOf]);

  const dragStart = (id: string, stage: ColumnKey) => (e: DragEvent) => {
    if (busyRef.current) return e.preventDefault();
    e.dataTransfer.setData(BEAD_DRAG_TYPE, id);
    e.dataTransfer.setData('text/plain', id);
    e.dataTransfer.effectAllowed = 'move';
    clearTimeout(noteTimer.current);
    setNote(undefined);
    dragRef.current = { id, stage };
    // Not in this event: some browsers cancel a drag when the dragged element changes while dragstart runs.
    setTimeout(() => dragRef.current?.id === id && setDrag(dragRef.current), 0);
  };
  /** The drag ended. Over a refused column with no drop (the browser never sends one), say why. */
  const dragEnd = () => {
    const d = dragRef.current;
    const to = overRef.current;
    if (d && to) {
      const card = cards.get(d.id);
      const v = card && dropVerdict(card, to, live.has(d.id), queued.has(d.id));
      if (v && !v.ok && v.reason) flash({ stage: to, kind: 'status', text: v.reason }, REFUSED_MS);
    }
    clearDrag();
  };

  const verdictFor = (stage: ColumnKey) => {
    const d = dragRef.current;
    const card = d && cards.get(d.id);
    return card ? dropVerdict(card, stage, live.has(card.id), queued.has(card.id)) : undefined;
  };
  /** A queued card dragged within Queued: dropping it on another queued card moves it to that place. */
  const reordering = (stage: ColumnKey) => stage === 'queued' && !!dragRef.current && queued.has(dragRef.current.id);

  /** Run one queue edit; the board and the queue are read again whatever the answer. */
  const editQueue = (edit: () => Promise<unknown>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    edit()
      .catch((err) => flash({ stage: 'queued', kind: 'alert', text: messageOf(err) }, ALERT_MS))
      .finally(() => {
        busyRef.current = false;
        setBusy(false);
        notifyChanged();
        reload();
      });
  };
  /** dragenter and dragover: allow the drop only where the verdict is ok, so the browser shows "not allowed" elsewhere. */
  const dragOver = (stage: ColumnKey) => (e: DragEvent) => {
    if (!hasBeadDrag(Array.from(e.dataTransfer.types)) || !dragRef.current) return;
    overRef.current = stage;
    setOver(stage);
    const v = verdictFor(stage);
    if (v?.ok || reordering(stage)) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    }
  };
  const dragLeave = (stage: ColumnKey) => (e: DragEvent) => {
    // Moving onto a child of the column is not leaving it.
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    if (overRef.current === stage) {
      overRef.current = undefined;
      setOver(undefined);
    }
  };
  const drop = (stage: ColumnKey) => (e: DragEvent) => {
    if (!hasBeadDrag(Array.from(e.dataTransfer.types))) return;
    e.preventDefault();
    const id = e.dataTransfer.getData(BEAD_DRAG_TYPE);
    const wasReorder = reordering(stage);
    clearDrag();
    const card = cards.get(id);
    if (!card || busyRef.current) return;
    if (wasReorder) {
      const onto = e.target instanceof Element ? e.target.closest<HTMLElement>('[data-bead-id]')?.dataset.beadId : undefined;
      const to = onto === undefined ? queue.length - 1 : queue.indexOf(onto);
      if (onto !== id && to >= 0) editQueue(() => setQueueOrder(move(queue, id, to)));
      return;
    }
    const v = dropVerdict(card, stage, live.has(id), queued.has(id));
    if (!v.ok) return;
    if (v.action === 'enqueue') return editQueue(() => addToQueue([id]));
    if (v.action === 'dequeue') return editQueue(() => removeFromQueue(id));
    busyRef.current = true;
    setBusy(true);
    const done = () => {
      busyRef.current = false;
      setBusy(false);
    };
    if (v.action === 'specify') {
      // The claim is made by `strand work` inside the terminal. The board never claims the bead itself.
      startSession(id, { mode: 'specify' })
        .then(
          ({ terminal }) => {
            onTerminalStarted(terminal);
            onExpandForSession();
            onTerminalsChanged();
            openBead(id);
            notifyChanged();
            stopFocus.current?.();
            stopFocus.current = focusTerminalOf(id);
          },
          (err) => flash({ stage: 'specify', kind: 'alert', text: messageOf(err) }, ALERT_MS),
        )
        .finally(done);
    } else {
      releaseBead(id)
        .then(
          // Released, but some session bindings were not cleared: say so rather than fail silently.
          (r) => r.warning && flash({ stage: 'backlog', kind: 'status', text: r.warning }, ALERT_MS),
          (err) => flash({ stage: 'backlog', kind: 'alert', text: messageOf(err) }, ALERT_MS),
        )
        // A stale board (409) needs the refresh as much as a success does.
        .finally(() => {
          notifyChanged();
          reload();
          done();
        });
    }
  };

  /** The drop outline a column (or a lane's cell of it) shows while a card is dragged over that stage. */
  const dropClass = (stage: ColumnKey): string => {
    const v = over === stage ? verdictFor(stage) : undefined;
    return v ? (v.ok ? ` ${DROP} outline-ring` : v.reason ? ` ${DROP} outline-border` : '') : '';
  };
  const dropTarget = (stage: ColumnKey) => ({ onDragEnter: dragOver(stage), onDragOver: dragOver(stage), onDragLeave: dragLeave(stage), onDrop: drop(stage) });
  /** The cards of one column (or one lane's cell of it); Queued cards carry their queue controls. */
  const cardsOf = (stage: ColumnKey, items: BeadCard[]): ReactNode =>
    items.map((c) => {
      const card = (
        <Card
          key={c.id}
          card={c}
          selected={c.id === selected}
          terminal={live.has(c.id)}
          dragging={drag?.id === c.id}
          drag={busy ? undefined : { onDragStart: dragStart(c.id, stage), onDragEnd: dragEnd }}
        />
      );
      // Beside the card, not in it: the card is a link.
      if (stage === 'review' && c.pr) {
        return (
          <div key={c.id}>
            {card}
            <div className="-mt-1 mb-2 flex justify-end text-xs text-muted-foreground">
              <PrButton pr={c.pr} short onError={onError} />
            </div>
          </div>
        );
      }
      if (stage !== 'queued') return card;
      const at = queue.indexOf(c.id);
      const next = queue[at + 1] ?? queue[at - 1];
      const inQueue = (id: string | undefined, which: string) => id && document.querySelector<HTMLElement>(`[aria-label="${CSS.escape(`Queue controls for ${id}`)}"] ${which}`);
      /** At the end of the queue the arrow pressed is off: the other one takes the focus. */
      const place = (by: 1 | -1) => (e: MouseEvent<HTMLElement>) => {
        keepFocus(e.currentTarget, () => inQueue(c.id, 'button:not(:disabled)') || undefined);
        editQueue(() => setQueueOrder(moveBy(queue, c.id, by)));
      };
      return (
        <div key={c.id}>
          {card}
          <div className="-mt-1 mb-2 flex items-center gap-1 text-xs text-muted-foreground" aria-label={`Queue controls for ${c.id}`}>
            <span className="mr-auto font-mono" title="Place in the queue">#{at + 1}</span>
            <IconButton icon={ArrowUpIcon} variant="outline" label={`Move ${c.id} up`} disabled={busy || at <= 0} onClick={place(-1)} />
            <IconButton icon={ArrowDownIcon} variant="outline" label={`Move ${c.id} down`} disabled={busy || at >= queue.length - 1} onClick={place(1)} />
            <Button type="button" variant="outline" size="xs" aria-label={`Remove ${c.id} from the queue`} disabled={busy} onClick={(e) => {
              keepFocus(e.currentTarget, () => inQueue(next, 'button:last-child:not(:disabled)') || (next ? undefined : document.querySelector<HTMLElement>(`.board [data-bead-id="${CSS.escape(c.id)}"]`)));
              editQueue(() => removeFromQueue(c.id));
            }}>Remove</Button>
          </div>
        </div>
      );
    });

  const legend = (
    // On the one-line toolbar of a narrow page it would push Clear out of view. Each light says what it is on hover.
    <span className={cn('inline-flex items-center gap-2.5 whitespace-nowrap text-xs text-muted-foreground', selected && '@max-3xl:hidden')} aria-label="Card light legend">
      {SESSION_LEGEND.map((l) => (
        <span key={l.state} className="inline-flex items-center gap-1">
          <Dot state={l.state} />
          {l.text}
        </span>
      ))}
    </span>
  );

  return (
    <>
      <div className="boardpane">
        <ViewControls view={view} options={options} onChange={setView} onClear={clearView} showEpic showMilestone compact={!!selected} trailing={legend} />
        <section className={cn('board bg-muted', !selected && 'border-b', lanes && 'lanes')} aria-label="Board" aria-busy={!data}>
          {COLUMNS.map((col) => {
            const { shown: items, total } = cols.get(col.key)!;
            const hidden = items.length !== total;
            const n = col.wip && data ? data.wip[col.wip] : undefined;
            const limit = col.wip && data ? data.wip.limits[col.wip] : undefined;
            const full = n !== undefined && limit !== undefined && wipState(n, limit) === 'full';
            const v = over === col.key ? verdictFor(col.key) : undefined;
            const reason = (v && !v.ok ? v.reason : '') || (note?.kind === 'status' && note.stage === col.key ? note.text : '');
            const alert = note?.kind === 'alert' && note.stage === col.key ? note.text : '';
            return (
              <div key={col.key} className={`col${dropClass(col.key)}`} {...dropTarget(col.key)}>
                <h3 className="mb-0.5 flex flex-wrap justify-between gap-x-1.5 text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  {col.label}
                  <span className="ml-auto inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 whitespace-nowrap">
                    {hidden && <span title={`${items.length} shown, ${total - items.length} hidden by the filters`}>{items.length} of {total}</span>}
                    {n !== undefined && limit !== undefined ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span
                            tabIndex={0}
                            aria-label={`WIP ${n} of ${limit}${full ? ', at the limit' : ''}`}
                            className={cn('rounded-full border px-1.5 font-mono text-xs', full && 'border-warning bg-warning text-warning-foreground')}
                          >
                            {n}/{limit}
                          </span>
                        </TooltipTrigger>
                        <TooltipContent>{`WIP ${n} of ${limit}${full ? ', at the limit' : ''}`}</TooltipContent>
                      </Tooltip>
                    ) : (
                      !hidden && <span>{total}</span>
                    )}
                  </span>
                </h3>
                <div className={cn('mb-2 min-h-[15px] text-xs', col.gate ? 'text-warning' : 'text-muted-foreground')}>
                  {col.key === 'queued' && queueState && !queueState.available ? queueState.reason ?? 'the queue is not available' : col.sub}
                </div>
                <div className="dropmsg mb-2 text-xs text-warning" role="status">{reason}</div>
                {alert && <div className="dropmsg mb-2 text-xs text-destructive" role="alert">{alert}</div>}
                {!lanes && cardsOf(col.key, items)}
                {!lanes && data && items.length === 0 && <div className="text-xs text-muted-foreground">{total > 0 ? 'No matches' : 'Empty'}</div>}
              </div>
            );
          })}
          {lanes?.map((lane) => {
            const name = lane.milestone?.title ?? 'No milestone';
            const due = lane.milestone && dueText(lane.milestone);
            return (
              <Fragment key={lane.key}>
                <h4 className="lane flex items-center gap-1.5 border-t pt-2 text-xs font-semibold" data-lane={lane.key}>
                  <FlagIcon aria-hidden="true" className="size-3.5 text-muted-foreground" />
                  {name}
                  {due && <span className={cn('font-normal', due.overdue ? 'text-destructive' : 'text-muted-foreground')}>{due.text}</span>}
                  <span className="font-normal text-muted-foreground">{lane.shown === 1 ? '1 bead' : `${lane.shown} beads`}</span>
                </h4>
                {lane.columns.map(({ stage, shown }) => (
                  <div key={stage} className={`col${dropClass(stage)}`} aria-label={`${name}: ${COLUMNS.find((c) => c.key === stage)!.label}`} {...dropTarget(stage)}>
                    {cardsOf(stage, shown)}
                  </div>
                ))}
              </Fragment>
            );
          })}
        </section>
      </div>
      {!selected && (
        <section className="detail empty">
          <p className="text-xs text-muted-foreground">{data ? `${data.cards.length} beads — select a card to see its spec, relations and artefacts.` : 'Loading…'}</p>
        </section>
      )}
    </>
  );
}
