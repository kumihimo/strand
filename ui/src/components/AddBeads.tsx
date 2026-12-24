import { useEffect, useMemo, useState } from 'react';
import type { ContainerKind } from '../../../src/core/container-rules.ts';
import { getBoard, placeBeads } from '../api.ts';
import { notifyChanged } from '../changes.ts';
import { showFocused } from '../fieldInView.ts';
import { addCandidates, keepTicks, placeOf } from '../lib/containers.ts';
import { messageOf } from '../lib/errors.ts';
import { useApi } from '../useApi.ts';
import { BeadHover } from './BeadHover.tsx';
import { EpicDot } from './EpicDot.tsx';
import { Loading, Nothing } from './Notice.tsx';
import { Button } from './ui/button.tsx';
import { Checkbox } from './ui/checkbox.tsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog.tsx';
import { FieldError, FieldLegend, FieldSet } from './ui/field.tsx';
import { Input } from './ui/input.tsx';
import { Label } from './ui/label.tsx';
import { plural } from '../../../src/core/names.ts';

type P = { kind: ContainerKind; id: string; title: string; focusBack: () => HTMLElement | null; onClose: () => void; onError: (e: unknown) => void };

/** Tick beads to put in the epic or the milestone it was opened on. A bead that is in another one moves to this one. */
export function AddBeads({ kind, id, title, focusBack, onClose, onError }: P) {
  const { data, reload } = useApi(getBoard, 'board', onError);
  const [query, setQuery] = useState('');
  const [closed, setClosed] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const groups = useMemo(() => addCandidates(data?.cards ?? [], kind, id, query, closed, picked), [data, kind, id, query, closed, picked]);
  useEffect(() => {
    if (data) setPicked((p) => keepTicks(data.cards, kind, id, p));
  }, [data, kind, id]);
  const milestoneTitle = (m: string) => data?.milestones.find((x) => x.id === m)?.title ?? m;
  const add = () => {
    if (busy || picked.length === 0) return;
    setBusy(true);
    setError(undefined);
    // Where this list has each bead: the server refuses one that has moved since, and the list is read again.
    const from = Object.fromEntries((data?.cards ?? []).filter((c) => picked.includes(c.id)).map((c) => [c.id, placeOf(kind, c)]));
    placeBeads(kind, picked, id, from)
      .then(onClose, (err) => {
        setError(messageOf(err));
        reload();
      })
      .finally(() => {
        // After a failure too: some may have moved.
        notifyChanged();
        setBusy(false);
      });
  };
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && onClose()}>
      <DialogContent className="flex max-h-[90vh] flex-col sm:max-w-lg forced-colors:border" onFocus={showFocused} onCloseAutoFocus={(e) => (e.preventDefault(), focusBack()?.focus())}>
        <DialogHeader>
          <DialogTitle>Add beads to {title}</DialogTitle>
          <DialogDescription>A bead in another {kind} moves here.</DialogDescription>
        </DialogHeader>
        <Input type="search" aria-label="Filter beads by id or title" placeholder="Filter by id or title" value={query} onChange={(e) => setQuery(e.target.value)} />
        <Label className="gap-1.5 text-xs font-normal">
          <Checkbox checked={closed} onCheckedChange={(v) => setClosed(v === true)} disabled={busy} />
          Closed beads too
        </Label>
        {!data && <Loading />}
        {data && groups.length === 0 && <Nothing>{query.trim() ? 'No bead matches.' : `No ${closed ? '' : 'open '}beads to add.`}</Nothing>}
        <div className="relative -mr-4 max-h-[50vh] min-h-16 overflow-auto pr-1.5 scrollbar-gutter-stable empty:hidden" role="group" aria-label="Beads to add">
          {groups.map((g) => (
            <FieldSet key={g.epic ?? ''} className="mb-3 gap-0">
              <FieldLegend variant="label" className="mb-1">
                {g.epic ? (
                  <BeadHover id={g.epic} named>
                    <span className="inline-flex items-center gap-1.5"><EpicDot epic={g.cards[0]!.epic} />{g.epic} {g.cards[0]!.epic?.title}</span>
                  </BeadHover>
                ) : (
                  <span className="inline-flex items-center gap-1.5"><EpicDot />No epic</span>
                )}
              </FieldLegend>
              {g.cards.map((c) => (
                <BeadHover key={c.id} id={c.id} named>
                  <Label className="cursor-pointer gap-1.5 py-0.5 text-xs leading-normal font-normal">
                    <Checkbox
                      checked={picked.includes(c.id)}
                      onCheckedChange={() => setPicked((p) => (p.includes(c.id) ? p.filter((x) => x !== c.id) : [...p, c.id]))}
                      disabled={busy}
                      aria-label={`Add ${c.id}`}
                    />
                    <span className="font-mono text-xs text-muted-foreground">{c.id}</span>
                    <span className="min-w-0 flex-1 truncate">{c.title}</span>
                    {c.status === 'closed' && <span className="text-xs text-muted-foreground">Closed</span>}
                    {kind === 'milestone' && c.milestone && <span className="text-xs text-muted-foreground">Moves from {milestoneTitle(c.milestone)}</span>}
                  </Label>
                </BeadHover>
              ))}
            </FieldSet>
          ))}
        </div>
        {error && <FieldError>{error}</FieldError>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="button" onClick={add} disabled={busy || picked.length === 0}>
            {busy ? 'Adding…' : picked.length === 0 ? 'Add beads' : `Add ${plural(picked.length, 'bead')}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
