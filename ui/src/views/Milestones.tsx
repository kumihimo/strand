import { useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { FlagIcon, PlusIcon } from 'lucide-react';
import { cn } from 'cn';
import type { BeadCard, Milestone } from '../../../src/cockpit/model.ts';
import { assignMilestone, createMilestone, getBoard, getEpics, getMilestones } from '../api.ts';
import { notifyChanged, useOnChanged } from '../changes.ts';
import { useDirty } from '../useDirty.ts';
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
import { Field, FieldError, FieldLabel, FieldLegend, FieldSet } from '../components/ui/field.tsx';
import { Label } from '../components/ui/label.tsx';
import { TableCell, TableRow } from '../components/ui/table.tsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../components/ui/dialog.tsx';
import { showFocused } from '../fieldInView.ts';
import { Input } from '../components/ui/input.tsx';
import type { ChatProps } from '../lib/chat.ts';
import { keepFocus } from '../keepFocus.ts';
import { messageOf } from '../lib/errors.ts';
import { stageLabel } from '../lib/format.ts';
import { STAGE_ORDER } from '../lib/filter.ts';
import { epicColour } from '../lib/lanes.ts';
import { PILL_WRAPS, TITLE_GIVES } from '../lib/look.ts';
import { addCandidates, dueText, newMilestoneProblems } from '../lib/milestones.ts';
import { milestoneProgress } from '../lib/progress.ts';
import { milestoneHref, parseRoute } from '../lib/route.ts';
import { MILESTONE_TABLE, sortTable } from '../lib/tables.ts';
import { useCurrentRoute } from '../useRoute.ts';
import { useStoredSort } from '../useStoredView.ts';
import { useApi } from '../useApi.ts';
import { usePoll } from '../usePoll.ts';

const POLL_MS = 15_000;

/** The epic colour as a small dot, with the epic id for a screen reader. */
function EpicDot({ epic }: { epic?: string }) {
  if (!epic) return <span className="inline-block size-2.5" aria-hidden="true" />;
  return <span className="inline-block size-2.5 shrink-0 rounded-full" style={{ background: epicColour(epic) }} title={`Epic ${epic}`} />;
}

function Due({ m }: { m: Milestone }) {
  const d = dueText(m);
  if (!d) return <span className="text-muted-foreground">no due date</span>;
  return <span className={d.overdue ? 'font-medium text-destructive' : 'text-muted-foreground'}>{d.text}</span>;
}

const Progress = ({ m }: { m: Milestone }) => <ProgressBar name={`Progress of ${m.title}`} percent={milestoneProgress(m)} />;

/** Files a milestone: a name and an optional due date, each checked on its own. */
function NewMilestone({ onCreated, onDirty }: { onCreated: (id: string) => void; onDirty: (dirty: boolean) => void }) {
  const [title, setTitle] = useState('');
  const [due, setDue] = useState('');
  const [errors, setErrors] = useState<ReturnType<typeof newMilestoneProblems>>({});
  const [serverError, setServerError] = useState<string>();
  const [busy, setBusy] = useState(false);
  useDirty(title.trim() !== '' || due !== '', onDirty);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const problems = newMilestoneProblems(title, due);
    setErrors(problems);
    setServerError(undefined);
    if (Object.keys(problems).length || busy) return;
    setBusy(true);
    createMilestone(due ? { title: title.trim(), due } : { title: title.trim() })
      .then(
        (m) => {
          setTitle('');
          setDue('');
          notifyChanged();
          onCreated(m.id);
        },
        (err) => setServerError(messageOf(err)),
      )
      .finally(() => setBusy(false));
  };
  return (
    <form className="mb-3.5 flex flex-wrap items-start gap-2" onSubmit={submit} noValidate aria-label="New milestone">
      <Field className="min-w-48 flex-1">
        <FieldLabel htmlFor="nm-title">New milestone</FieldLabel>
        <Input id="nm-title" value={title} placeholder="MVP" onChange={(e) => setTitle(e.target.value)} aria-invalid={!!errors.title} aria-describedby={errors.title ? 'nm-title-err' : undefined} />
        {errors.title && <FieldError id="nm-title-err">{errors.title}</FieldError>}
      </Field>
      <Field className="w-auto">
        <FieldLabel htmlFor="nm-due">Due date (optional)</FieldLabel>
        <Input id="nm-due" type="date" value={due} onChange={(e) => setDue(e.target.value)} aria-invalid={!!errors.due} aria-describedby={errors.due ? 'nm-due-err' : undefined} />
        {errors.due && <FieldError id="nm-due-err">{errors.due}</FieldError>}
      </Field>
      <Button type="submit" className="mt-6.75" disabled={busy}>
        <PlusIcon aria-hidden="true" />
        {busy ? 'Creating…' : 'Create milestone'}
      </Button>
      {serverError && <FieldError>{serverError}</FieldError>}
    </form>
  );
}

/** Tick open beads to put in the milestone. A bead in another milestone moves to this one. */
function AddBeads({ m, milestoneTitles, opener, onClose, onError }: { m: Milestone; milestoneTitles: Record<string, string>; opener: RefObject<HTMLButtonElement | null>; onClose: () => void; onError: (e: unknown) => void }) {
  const { data } = useApi(getBoard, 'board', onError);
  const { data: epics } = useApi(getEpics, 'epics', onError);
  const epicTitles = useMemo(() => Object.fromEntries((epics ?? []).map((e) => [e.id, e.title])), [epics]);
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const groups = useMemo(() => addCandidates(data?.cards ?? [], m.id, query), [data, m.id, query]);
  const toggle = (id: string) => setPicked((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const add = () => {
    if (busy || picked.length === 0) return;
    setBusy(true);
    setError(undefined);
    assignMilestone(picked, m.id)
      .then(
        () => {
          notifyChanged();
          onClose();
        },
        (err) => setError(messageOf(err)),
      )
      .finally(() => setBusy(false));
  };
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-auto sm:max-w-lg forced-colors:border" onFocus={showFocused} onCloseAutoFocus={(e) => (e.preventDefault(), opener.current?.focus())}>
        <DialogHeader>
          <DialogTitle>Add beads to {m.title}</DialogTitle>
          <DialogDescription>Tick the beads that belong in this milestone. A bead already in another milestone moves here.</DialogDescription>
        </DialogHeader>
        <Input type="search" aria-label="Filter beads by id or title" placeholder="Filter id or title" value={query} onChange={(e) => setQuery(e.target.value)} />
        {!data && <Loading />}
        {data && groups.length === 0 && <Nothing>No open beads to add.</Nothing>}
        <div className="max-h-[50vh] overflow-auto" role="group" aria-label="Beads to add">
          {groups.map((g) => (
            <FieldSet key={g.epic ?? ''} className="mb-3 gap-0">
              <FieldLegend variant="label" className="mb-1 flex items-center gap-1.5">
                <EpicDot epic={g.epic} />
                {g.epic ? `${g.epic} ${epicTitles[g.epic] ?? ''}` : 'No epic'}
              </FieldLegend>
              {g.cards.map((c) => (
                <Label key={c.id} className="cursor-pointer gap-1.5 py-0.5 text-xs leading-normal font-normal">
                  <Checkbox checked={picked.includes(c.id)} onCheckedChange={() => toggle(c.id)} disabled={busy} aria-label={`Add ${c.id}`} />
                  <span className="font-mono text-xs text-muted-foreground">{c.id}</span>
                  <span className="min-w-0 flex-1 truncate">{c.title}</span>
                  {c.milestone && <span className="text-xs text-muted-foreground">moves from {milestoneTitles[c.milestone] ?? c.milestone}</span>}
                </Label>
              ))}
            </FieldSet>
          ))}
        </div>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="button" onClick={add} disabled={busy || picked.length === 0}>
            {busy ? 'Adding…' : picked.length === 1 ? 'Add 1 bead' : `Add ${picked.length} beads`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BeadRow({ c, onRemove, busy }: { c: BeadCard; onRemove: (pressed: HTMLElement) => void; busy: boolean }) {
  const open = useCurrentRoute().beadId === c.id;
  return (
    <TableRow data-state={open ? 'selected' : undefined}>
      <TableCell><EpicDot epic={c.parent} /></TableCell>
      <TableCell><BeadLink id={c.id} row /></TableCell>
      <TableCell><PriorityPill priority={c.priority} /></TableCell>
      <TableCell className="whitespace-normal"><div className={TITLE_GIVES}>{c.title}</div></TableCell>
      <TableCell><Pill>{c.type}</Pill></TableCell>
      <TableCell className={PILL_WRAPS}><StatusPill card={c} /></TableCell>
      <TableCell className="whitespace-nowrap">{stageLabel(c.stage)}</TableCell>
      <TableCell className="@max-[800px]:whitespace-normal"><ShortDate iso={c.createdAt} /></TableCell>
      <TableCell>
        <Button type="button" variant="outline" size="xs" className="-my-0.5" disabled={busy} onClick={(e) => onRemove(e.currentTarget)} aria-label={`Remove ${c.id} from the milestone`}>
          Remove
        </Button>
      </TableCell>
    </TableRow>
  );
}

export function MilestonesView({ selected, onError, liveChats, onOpenChat, onDirty }: { selected?: string; onError: (e: unknown) => void; onDirty: (dirty: boolean) => void } & ChatProps) {
  const route = useCurrentRoute();
  const { data, reload } = useApi(getMilestones, 'milestones', onError);
  usePoll(reload, POLL_MS);
  useOnChanged(reload);
  const addBtn = useRef<HTMLButtonElement>(null);
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string>();
  const [sort, setSort] = useStoredSort(MILESTONE_TABLE);
  const m = data?.find((x) => x.id === selected) ?? data?.[0];
  const titles = useMemo(() => {
    const t: Record<string, string> = {};
    for (const x of data ?? []) t[x.id] = x.title;
    return t;
  }, [data]);
  /** Then the next row's Remove has the focus, else the one before it, else Add beads. */
  const remove = (id: string, pressed: HTMLElement) => {
    const row = pressed.closest('tr');
    const near = (row?.nextElementSibling ?? row?.previousElementSibling)?.querySelector<HTMLElement>('button:last-child');
    keepFocus(pressed, () => (near ? (near.matches(':disabled') ? undefined : near) : addBtn.current));
    setBusy(true);
    setMsg(undefined);
    assignMilestone([id], null)
      .then(() => notifyChanged(), (err) => setMsg(messageOf(err)))
      .finally(() => setBusy(false));
  };

  return (
    <section aria-label="Milestones" aria-busy={!data}>
      <h2 className="mb-1 text-lg font-semibold">Milestones</h2>
      <p className="mb-3.5 text-muted-foreground">
        A milestone is a release target, such as MVP. It takes beads from any epic and leaves their priority alone. On the Board, Group by milestone shows one lane per milestone.
      </p>
      <NewMilestone onDirty={onDirty} onCreated={(id) => (location.hash = milestoneHref(parseRoute(location.hash), id))} />
      {!data && <Loading />}
      {data && data.length === 0 && <Nothing page>No milestones yet. Name one above and press Create milestone.</Nothing>}
      {data && m && (
        <div className="epics">
          <nav className="elist" aria-label="Milestone list">
            {data.map((x) => (
              <div key={x.id} className="cardwrap mb-2">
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
              <Pill className="font-mono">{m.id}</Pill>
              <span className="text-xs"><Due m={m} /></span>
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
              <Button ref={addBtn} type="button" onClick={() => setAdding(true)}>
                <PlusIcon aria-hidden="true" />
                Add beads
              </Button>
              {m.total > 0 && <span className="text-xs text-muted-foreground">{m.done} of {m.total} done</span>}
            </div>
            {msg && <Notice kind="error">{msg}</Notice>}
            {m.children.length === 0 ? (
              <Nothing>No beads yet. Add some with Add beads, or pick this milestone in New bead or Edit.</Nothing>
            ) : (
              <DataTable table={MILESTONE_TABLE} sort={sort} onSort={setSort} className="[&_td]:align-top">
                {sortTable(MILESTONE_TABLE, m.children, sort).map((c) => (
                  <BeadRow key={c.id} c={c} busy={busy} onRemove={(pressed) => remove(c.id, pressed)} />
                ))}
              </DataTable>
            )}
          </Card>
          {adding && <AddBeads m={m} milestoneTitles={titles} opener={addBtn} onClose={() => setAdding(false)} onError={onError} />}
        </div>
      )}
    </section>
  );
}
