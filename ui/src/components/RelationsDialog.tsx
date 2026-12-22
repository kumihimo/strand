import { useId, useState, type FormEvent } from 'react';
import type { BeadCard, BeadDetail } from '../../../src/cockpit/model.ts';
import { linkProblem, type LinkKind } from '../../../src/core/bead-rules.ts';
import { editLink } from '../api.ts';
import { ADD_LINK_KINDS, linkGroups } from '../lib/detail.ts';
import { messageOf } from '../lib/errors.ts';
import { FieldError, FieldLabel } from './form.tsx';
import { StatusPill } from './Pill.tsx';
import { Button } from './ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from './ui/dialog.tsx';
import { Input } from './ui/input.tsx';
import { NativeSelect, NativeSelectOption } from './ui/native-select.tsx';

/**
 * The Relations button and its dialog: the bead's blocks, blocked by, related and discovered-from links, each with
 * a Remove button, and a row to add a link. Parent and children change through Edit.
 */
export function RelationsDialog({ d, cards, onChanged }: { d: BeadDetail; cards: Map<string, BeadCard>; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<LinkKind>('blocks');
  const [target, setTarget] = useState('');
  const [error, setError] = useState<string>();
  const [removeError, setRemoveError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const kindId = useId();
  const targetId = useId();
  const errId = useId();

  const run = (body: Parameters<typeof editLink>[1], onFail: (m: string) => void, onOk: () => void = () => {}) => {
    setBusy(true);
    editLink(d.id, body)
      .then(
        () => {
          onOk();
          onChanged();
        },
        (e) => onFail(messageOf(e)),
      )
      .finally(() => setBusy(false));
  };
  const add = (e: FormEvent) => {
    e.preventDefault();
    setRemoveError(undefined);
    const body = { action: 'add' as const, kind, target: target.trim() };
    const bad = linkProblem(d.id, body);
    if (bad) return setError(bad.charAt(0).toUpperCase() + bad.slice(1) + '.');
    run(body, setError, () => setTarget(''));
  };
  const remove = (k: LinkKind, id: string) => {
    setRemoveError(undefined);
    run({ action: 'remove', kind: k, target: id }, setRemoveError);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        if (busy) return;
        setOpen(o);
        setError(undefined);
        setRemoveError(undefined);
      }}
    >
      {/* The trigger, so focus comes back to it. */}
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="xs">Relations</Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90vh] overflow-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Relations of {d.id}</DialogTitle>
          <DialogDescription>{d.title}</DialogDescription>
        </DialogHeader>
        <div aria-busy={busy}>
          {linkGroups(d.relations).map((g) => (
            <section key={g.kind} className="mb-2" aria-label={g.label}>
              <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{g.label}</h3>
              {g.ids.length === 0 ? (
                <p className="text-xs text-muted-foreground">None.</p>
              ) : (
                <ul>
                  {g.ids.map((id) => {
                    const card = cards.get(id);
                    return (
                      <li key={id} className="flex items-center gap-2 border-b py-1 text-xs">
                        <span className="font-mono">{id}</span>
                        <span className="min-w-0 flex-1 truncate">{card?.title}</span>
                        {card && <StatusPill card={card} />}
                        <Button type="button" variant="outline" size="xs" disabled={busy} aria-label={`Remove ${g.label.toLowerCase()} link to ${id}`} onClick={() => remove(g.kind, id)}>
                          Remove
                        </Button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          ))}
          {removeError && <p className="text-xs text-destructive" role="alert">{removeError}</p>}
        </div>
        <form onSubmit={add} noValidate className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-2">
          <div>
            <FieldLabel htmlFor={kindId}>This bead</FieldLabel>
            <NativeSelect id={kindId} value={kind} onChange={(e) => setKind(e.target.value as LinkKind)}>
              {ADD_LINK_KINDS.map(([k, label]) => (
                <NativeSelectOption key={k} value={k}>{label}</NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div>
            <FieldLabel htmlFor={targetId}>Bead id</FieldLabel>
            <Input
              id={targetId}
              className="font-mono"
              value={target}
              onChange={(e) => (setTarget(e.target.value), setError(undefined))}
              aria-invalid={!!error}
              aria-describedby={error ? errId : undefined}
              autoComplete="off"
            />
          </div>
          <Button type="submit" disabled={busy}>Add</Button>
          {error && (
            <div className="col-span-3 mt-1">
              <FieldError id={errId} alert>{error}</FieldError>
            </div>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
