import { useRef, useState } from 'react';
import { FlagIcon, PlusIcon } from 'lucide-react';
import { cn } from 'cn';
import type { BeadCard, Milestone } from '../../../src/cockpit/model.ts';
import { getMilestones, placeBeads } from '../api.ts';
import { notifyChanged, useOnChanged } from '../changes.ts';
import { AddBeads } from '../components/AddBeads.tsx';
import { ChatButton } from '../components/ChatButton.tsx';
import { BeadHover } from '../components/BeadHover.tsx';
import { BeadLink } from '../components/BeadLink.tsx';
import { ContainerActions } from '../components/ContainerActions.tsx';
import { useEdit } from '../components/useEdit.tsx';
import { EpicDot, NamedEpicDot } from '../components/EpicDot.tsx';
import { DataTable } from '../components/DataTable.tsx';
import { Loading, Nothing, Notice } from '../components/Notice.tsx';
import { ShortDate } from '../components/ShortDate.tsx';
import { ProgressBar } from '../components/ProgressBar.tsx';
import { Pill, PriorityPill, StatusPill } from '../components/Pill.tsx';
import { Button } from '../components/ui/button.tsx';
import { Card } from '../components/ui/card.tsx';
import { TableCell, TableRow } from '../components/ui/table.tsx';
import type { ChatProps } from '../lib/chat.ts';
import { keepFocus } from '../keepFocus.ts';
import { containerFacts, takenOutText } from '../lib/containers.ts';
import { messageOf } from '../lib/errors.ts';
import { stageLabel } from '../lib/format.ts';
import { STAGE_ORDER } from '../lib/filter.ts';
import { PILL_WRAPS, TITLE_GIVES } from '../lib/look.ts';
import { dueText } from '../lib/milestones.ts';
import { milestoneProgress } from '../lib/progress.ts';
import { milestoneHref, parseRoute, viewHref } from '../lib/route.ts';
import { MILESTONE_TABLE, sortTable } from '../lib/tables.ts';
import { dropBead, useCurrentRoute } from '../useRoute.ts';
import { useStay } from '../useStay.ts';
import { useStoredSort } from '../useStoredView.ts';
import { useApi } from '../useApi.ts';
import { usePoll } from '../usePoll.ts';

const POLL_MS = 15_000;

function Due({ m }: { m: Milestone }) {
  const d = dueText(m);
  if (!d) return <span className="text-muted-foreground">no due date</span>;
  return <span className={d.overdue ? 'font-medium text-destructive' : 'text-muted-foreground'}>{d.text}</span>;
}

const Progress = ({ m }: { m: Milestone }) => <ProgressBar name={`Progress of ${m.title}`} percent={milestoneProgress(m)} />;

function BeadRow({ c, onRemove, busy }: { c: BeadCard; onRemove: (pressed: HTMLElement) => void; busy: boolean }) {
  const open = useCurrentRoute().beadId === c.id;
  return (
    <TableRow data-state={open ? 'selected' : undefined}>
      <TableCell><NamedEpicDot epic={c.epic} /></TableCell>
      <TableCell><BeadLink id={c.id} row /></TableCell>
      <TableCell><PriorityPill priority={c.priority} /></TableCell>
      <TableCell className="whitespace-normal"><BeadHover id={c.id}><div className={TITLE_GIVES}>{c.title}</div></BeadHover></TableCell>
      <TableCell><Pill>{c.type}</Pill></TableCell>
      <TableCell className={PILL_WRAPS}><StatusPill card={c} /></TableCell>
      <TableCell className="whitespace-nowrap">{stageLabel(c.stage)}</TableCell>
      <TableCell className="@max-[900px]:whitespace-normal"><ShortDate iso={c.createdAt} /></TableCell>
      <TableCell>
        <Button type="button" variant="outline" size="xs" className="-my-0.5" disabled={busy} onClick={(e) => onRemove(e.currentTarget)} aria-label={`Remove ${c.id} from the milestone`}>
          Remove
        </Button>
      </TableCell>
    </TableRow>
  );
}

type P = {
  selected?: string;
  onError: (e: unknown) => void;
  /** The Edit form holds unsaved text. */
  onDirty: (dirty: boolean) => void;
  /** What a delete did not finish. */
  onWarning: (text: string | undefined) => void;
  /** Open New milestone; focus comes back to the button. */
  onNew: (opener: HTMLElement) => void;
} & ChatProps;

export function MilestonesView({ selected, onError, liveChats, onOpenChat, onDirty, onWarning, onNew }: P) {
  const route = useCurrentRoute();
  const { data, reload } = useApi(getMilestones, 'milestones', onError);
  usePoll(reload, POLL_MS);
  useOnChanged(reload);
  const addBtn = useRef<HTMLButtonElement>(null);
  const stay = useStay();
  const newBtn = useRef<HTMLButtonElement>(null);
  const edit = useEdit({ onSaved: notifyChanged, onDirty, onError, fallback: () => newBtn.current });
  /** The one Add beads was opened on. The page may show another one by the time it is answered. */
  const [adding, setAdding] = useState<{ id: string; title: string }>();
  const [busy, setBusy] = useState(false);
  /** Kept with the milestone it is about: another one starts with none. */
  const [msg, setMsg] = useState<{ on: string; kind: 'done' | 'error'; text: string }>();
  const [sort, setSort] = useStoredSort(MILESTONE_TABLE);
  const m = data && stay.pick(data, selected);
  /** Then the next row's Remove has the focus, else the one before it, else Add beads. */
  const remove = (id: string, type: string, pressed: HTMLElement) => {
    const on = m!.id;
    const row = pressed.closest('tr, li');
    const near = (row?.nextElementSibling ?? row?.previousElementSibling)?.querySelector<HTMLElement>('button:last-child');
    keepFocus(pressed, () => (near ? (near.matches(':disabled') ? undefined : near) : addBtn.current));
    setBusy(true);
    setMsg(undefined);
    placeBeads('milestone', [id], null, { [id]: on })
      .then(() => setMsg({ on, kind: 'done', text: takenOutText('milestone', id, type) }), (err) => setMsg({ on, kind: 'error', text: messageOf(err) }))
      .finally(() => {
        setBusy(false);
        notifyChanged();
      });
  };

  return (
    <section aria-label="Milestones" aria-busy={!data}>
      <h2 className="mb-1 text-lg font-semibold">Milestones</h2>
      <p className="mb-3.5 text-muted-foreground">
        A milestone is a release target, such as MVP. It takes beads from any epic and leaves their priority alone. On the Board, Group by milestone shows one lane per milestone.
      </p>
      <Button ref={newBtn} type="button" className="mb-3.5" aria-haspopup="dialog" onClick={(e) => onNew(e.currentTarget)}>
        <PlusIcon aria-hidden="true" />
        New milestone
      </Button>
      {!data && <Loading />}
      {data && data.length === 0 && <Nothing page>No milestones yet. Make one with New milestone.</Nothing>}
      {data && m && (
        <div className="epics">
          <nav className="elist" aria-label="Milestone list">
            {data.map((x) => (
              <div key={x.id} className="cardwrap mb-2">
                <BeadHover id={x.id} named>
                  <a className="block rounded-lg text-inherit no-underline focus-visible:outline-2 focus-visible:outline-ring" href={milestoneHref(route, x.id)} aria-current={x.id === m.id ? 'true' : undefined}>
                    <Card size="sm" className={cn('gap-0.5 px-3 py-2.5 hover:ring-foreground/25', x.id === m.id && 'ring-2 ring-primary hover:ring-primary')}>
                      <div className="flex items-center gap-1 pr-20 text-xs">
                        <FlagIcon aria-hidden="true" className="size-3.5 flex-none text-muted-foreground" />
                        <b className="min-w-0 text-sm">{x.title}</b>
                        {x.status === 'closed' && <Pill>closed</Pill>}
                      </div>
                      <div className="text-xs"><Due m={x} /></div>
                      <Progress m={x} />
                      {x.total > 0 && <div className="text-xs text-muted-foreground">{x.done}/{x.total} done</div>}
                    </Card>
                  </a>
                </BeadHover>
                {/* A closed milestone starts no chat; one still live can be stopped. */}
                {(x.status !== 'closed' || liveChats.has(x.id)) && (
                  <ChatButton id={x.id} live={liveChats.has(x.id)} onOpen={() => onOpenChat({ kind: 'milestone', scope: x.id, title: x.title })} />
                )}
              </div>
            ))}
          </nav>
          <Card className="min-w-0 gap-0 px-3.5 py-3" aria-label={`Milestone ${m.title}`}>
            <div className="flex flex-wrap items-center gap-1.5">
              <FlagIcon aria-hidden="true" className="size-4 text-muted-foreground" />
              <h3 className="text-base font-semibold">{m.title}</h3>
              <BeadLink id={m.id} />
              <PriorityPill priority={m.priority} />
              {m.status === 'closed' && <Pill>closed</Pill>}
              <span className="text-xs"><Due m={m} /></span>
            </div>
            <div className="my-2 flex flex-wrap items-center gap-2" key={m.id}>
              {m.status !== 'closed' && edit.button(m.id)}
              {edit.notice(m.id)}
              <ContainerActions
                id={m.id}
                facts={containerFacts({ type: 'milestone', status: m.status, children: 0 }, liveChats.has(m.id))}
                onChanged={notifyChanged}
                afterDelete={() => newBtn.current}
                onDeleted={(warning) => {
                  onWarning(warning);
                  dropBead(m.id);
                  location.hash = viewHref(parseRoute(location.hash), 'milestones');
                  notifyChanged();
                }}
              />
            </div>
            {/* A milestone with no beads says so below. */}
            {m.total > 0 && (
              <>
                <Progress m={m} />
                <div className="mb-2.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground" aria-label="Beads per stage">
                  {STAGE_ORDER.map((s) => (
                    <span key={s}>{stageLabel(s)} {m.counts[s]}</span>
                  ))}
                </div>
              </>
            )}
            <div className="my-2 flex items-center gap-2.5">
              {m.status !== 'closed' && (
                <Button ref={addBtn} type="button" aria-haspopup="dialog" onClick={() => setAdding({ id: m.id, title: m.title })}>
                  <PlusIcon aria-hidden="true" />
                  Add beads
                </Button>
              )}
              {m.total > 0 && <span className="text-xs text-muted-foreground">{m.done} of {m.total} done</span>}
            </div>
            {msg?.on === m.id && <Notice kind={msg.kind}>{msg.text}</Notice>}
            {m.children.length === 0 ? (
              <Nothing>No beads yet. Add some with Add beads, or pick this milestone in New bead or Edit.</Nothing>
            ) : (
              <DataTable table={MILESTONE_TABLE} sort={sort} onSort={setSort} className="[&_td]:align-top">
                {sortTable(MILESTONE_TABLE, m.children, sort).map((c) => (
                  <BeadRow key={c.id} c={c} busy={busy} onRemove={(pressed) => remove(c.id, c.type, pressed)} />
                ))}
              </DataTable>
            )}
            {m.epics.length > 0 && (
              <>
                <h4 className="mt-3 mb-1 text-xs font-medium text-muted-foreground">Epics in it, not counted above</h4>
                <ul className="flex flex-col gap-1">
                  {m.epics.map((e) => (
                    <li key={e.id} className="flex items-center gap-1.5 text-xs">
                      <EpicDot epic={e} />
                      <BeadLink id={e.id} row />
                      <BeadHover id={e.id}><span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{e.title}</span></BeadHover>
                      {e.status === 'closed' && <Pill>closed</Pill>}
                      <Button type="button" variant="outline" size="xs" disabled={busy} onClick={(x) => remove(e.id, e.type, x.currentTarget)} aria-label={`Remove ${e.id} from the milestone`}>
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </Card>
        </div>
      )}
      {adding && <AddBeads kind="milestone" {...adding} focusBack={() => addBtn.current ?? newBtn.current} onClose={() => setAdding(undefined)} onError={onError} />}
      {edit.form}
    </section>
  );
}
