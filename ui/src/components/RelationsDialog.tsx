import { useId, useState, type FormEvent } from 'react';
import { cn } from 'cn';
import type { BeadCard, BeadDetail } from '../../../src/cockpit/model.ts';
import { linkProblem, type LinkKind } from '../../../src/core/bead-rules.ts';
import { editLink } from '../api.ts';
import { ADD_LINK_KINDS, linkGroups } from '../lib/detail.ts';
import { showFocused } from '../fieldInView.ts';
import { useDirty } from '../useDirty.ts';
import { messageOf } from '../lib/errors.ts';
import { BeadHover } from './BeadHover.tsx';
import { Notice, Nothing } from './Notice.tsx';
import { StatusPill } from './Pill.tsx';
import { useDiscard } from './useDiscard.tsx';
import { Button } from './ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from './ui/dialog.tsx';
import { Field, FieldError, FieldLabel } from './ui/field.tsx';
import { Input } from './ui/input.tsx';
import { Item, ItemActions, ItemContent, ItemGroup } from './ui/item.tsx';
import { NativeSelect, NativeSelectOption } from './ui/native-select.tsx';
import { LONG_FORM_BODY } from '../lib/look.ts';

/**
 * The Relations button and its dialog: the bead's blocks, blocked by, related and discovered-from links, each with
 * a Remove button, and a row to add a link. Parent and children change through Edit.
 */
export function RelationsDialog({ d, cards, onChanged, onDirty }: { d: BeadDetail; cards: Map<string, BeadCard>; onChanged: () => void; onDirty: (dirty: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const [kind, setKind] = useState<LinkKind>('blocks');
  const [target, setTarget] = useState('');
  const [error, setError] = useState<string>();
  const [removeError, setRemoveError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const dirty = target.trim() !== '';
  const discard = useDiscard(dirty, () => {
    setOpen(false);
    setTarget('');
    setError(undefined);
    setRemoveError(undefined);
  });
  useDirty(dirty, onDirty);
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
        if (o) setOpen(true);
        else discard.leave();
      }}
    >
      {/* The trigger, so focus comes back to it. */}
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="xs">Relations</Button>
      </DialogTrigger>
      <DialogContent
        className="flex max-h-[90vh] flex-col sm:max-w-lg forced-colors:border"
        onFocus={(e) => {
          discard.onFocus(e);
          showFocused(e);
        }}
        onInteractOutside={(e) => dirty && e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Relations of {d.id}</DialogTitle>
          <DialogDescription>{d.title}</DialogDescription>
        </DialogHeader>
        <div className={cn(LONG_FORM_BODY, 'min-h-24')} aria-busy={busy}>
          {linkGroups(d.relations).map((g) => (
            <section key={g.kind} className="mb-2" aria-label={g.label}>
              <h3 className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{g.label}</h3>
              {g.ids.length === 0 ? (
                <Nothing>None.</Nothing>
              ) : (
                <ItemGroup className="gap-1!">
                  {g.ids.map((id) => {
                    const card = cards.get(id);
                    return (
                      <BeadHover key={id} id={id} named>
                        <Item role="listitem" size="xs" variant="outline" className="flex-nowrap py-1 text-xs">
                          <span className="font-mono">{id}</span>
                          <ItemContent className="min-w-0"><span className="truncate">{card?.title}</span></ItemContent>
                          <ItemActions>
                            {card && <StatusPill card={card} />}
                            <Button type="button" variant="outline" size="xs" disabled={busy} aria-label={`Remove ${g.label.toLowerCase()} link to ${id}`} onClick={() => remove(g.kind, id)}>
                              Remove
                            </Button>
                          </ItemActions>
                        </Item>
                      </BeadHover>
                    );
                  })}
                </ItemGroup>
              )}
            </section>
          ))}
          {removeError && <Notice kind="error">{removeError}</Notice>}
        </div>
        <form onSubmit={add} noValidate className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-end gap-2">
          <Field>
            <FieldLabel htmlFor={kindId}>This bead</FieldLabel>
            <NativeSelect id={kindId} value={kind} onChange={(e) => setKind(e.target.value as LinkKind)}>
              {ADD_LINK_KINDS.map(([k, label]) => (
                <NativeSelectOption key={k} value={k}>{label}</NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
          <Field>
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
          </Field>
          <Button type="submit" disabled={busy}>Add</Button>
          {error && (
            <FieldError id={errId} className="col-span-3">{error}</FieldError>
          )}
        </form>
      </DialogContent>
    </Dialog>
  );
}
