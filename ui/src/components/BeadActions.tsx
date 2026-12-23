import { cn } from 'cn';
import { useId, useRef, useState, type FormEvent } from 'react';
import { ChevronDownIcon } from 'lucide-react';
import type { BeadDetail } from '../../../src/cockpit/model.ts';
import { REASON_MAX, closeReasonProblem, closeVerdict, deleteVerdict, reopenVerdict, type Verdict } from '../../../src/core/bead-rules.ts';
import { closeBead, deleteBead, reopenBead } from '../api.ts';
import { DANGER, FORCED_EDGE } from '../lib/look.ts';
import { messageOf } from '../lib/errors.ts';
import { actionFactsOf } from '../lib/detail.ts';
import { Notice } from './Notice.tsx';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from './ui/alert-dialog.tsx';
import { Button } from './ui/button.tsx';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from './ui/dialog.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from './ui/dropdown-menu.tsx';
import { Field, FieldError, FieldLabel } from './ui/field.tsx';
import { Textarea } from './ui/textarea.tsx';
import { useDirty } from '../useDirty.ts';
import { useDiscard } from './useDiscard.tsx';

type P = {
  d: BeadDetail;
  /** The cockpit has a live terminal for this bead. The server checks again itself. */
  live: boolean;
  onChanged: () => void;
  /** A reason is typed in Close as won't do. */
  onDirty: (dirty: boolean) => void;
  /** The bead is gone: leave its detail. */
  onDeleted: () => void;
};

/** One menu item that is disabled with its reason when the rule refuses. */
function Item({ label, verdict, destructive, onSelect }: { label: string; verdict: Verdict; destructive?: boolean; onSelect: () => void }) {
  return (
    <DropdownMenuItem variant={destructive ? 'destructive' : 'default'} disabled={!verdict.ok} onSelect={onSelect} className="flex-col items-start gap-0">
      <span>{label}</span>
      {!verdict.ok && <span className="text-xs text-muted-foreground">{verdict.reason}</span>}
    </DropdownMenuItem>
  );
}

/**
 * The bead's Actions menu: Close as won't do or Reopen, and Delete. A refused item stays in the menu, disabled,
 * with the reason under it. Close and Delete ask first, in a dialog.
 */
export function BeadActions({ d, live, onChanged, onDirty, onDeleted }: P) {
  const [dialog, setDialog] = useState<'close' | 'delete'>();
  const [problem, setProblem] = useState<string>();
  const [note, setNote] = useState<string>();
  const [busy, setBusy] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const f = actionFactsOf(d, live);
  const closed = d.status === 'closed';

  const reopen = () => {
    setBusy(true);
    setProblem(undefined);
    setNote(undefined);
    reopenBead(d.id)
      .then(() => onChanged(), (e) => setProblem(messageOf(e)))
      .finally(() => setBusy(false));
  };
  /** The menu item that opened the dialog is gone, so focus goes back to the menu's button. */
  const focusBack = (e: Event) => {
    e.preventDefault();
    trigger.current?.focus();
  };
  const done = (warning?: string) => {
    setDialog(undefined);
    setNote(warning);
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button ref={trigger} type="button" variant="outline" size="xs" disabled={busy}>
            Actions <ChevronDownIcon aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-56">
          {closed ? (
            <Item label="Reopen" verdict={reopenVerdict(f)} onSelect={reopen} />
          ) : (
            <Item label="Close as won't do" verdict={closeVerdict(f)} onSelect={() => (setProblem(undefined), setDialog('close'))} />
          )}
          <DropdownMenuSeparator />
          <Item label="Delete" verdict={deleteVerdict(f)} destructive onSelect={() => (setProblem(undefined), setDialog('delete'))} />
        </DropdownMenuContent>
      </DropdownMenu>
      {problem && <Notice kind="error" className="my-0">{problem}</Notice>}
      {note && <Notice kind="warning" className="my-0">{note}</Notice>}
      {dialog === 'close' && (
        <CloseDialog
          d={d}
          onFocusBack={focusBack}
          onDirty={onDirty}
          onCancel={() => setDialog(undefined)}
          onClosed={(w) => {
            done(w);
            onChanged();
          }}
        />
      )}
      {dialog === 'delete' && (
        <DeleteDialog
          d={d}
          onFocusBack={focusBack}
          onCancel={() => setDialog(undefined)}
          onDeleted={() => {
            done();
            onDeleted();
          }}
        />
      )}
    </>
  );
}

function CloseDialog({ d, onFocusBack, onDirty, onCancel, onClosed }: { d: BeadDetail; onFocusBack: (e: Event) => void; onDirty: (dirty: boolean) => void; onCancel: () => void; onClosed: (warning?: string) => void }) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const field = useId();
  const errId = useId();
  const discard = useDiscard(reason.trim() !== '', onCancel);
  useDirty(reason.trim() !== '', onDirty);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const bad = closeReasonProblem(reason);
    if (bad) return setError(bad);
    setBusy(true);
    closeBead(d.id, reason.trim()).then(
      (r) => onClosed(r.warning),
      (err) => {
        setBusy(false);
        setError(messageOf(err));
      },
    );
  };
  return (
    <Dialog open onOpenChange={(o) => !o && !busy && discard.leave()}>
      <DialogContent className={cn('sm:max-w-md', FORCED_EDGE)} onCloseAutoFocus={onFocusBack} onEscapeKeyDown={(e) => (e.preventDefault(), !busy && discard.leave())} onInteractOutside={(e) => reason.trim() !== '' && e.preventDefault()}>
        <form onSubmit={submit} onFocus={discard.onFocus} noValidate aria-busy={busy} className="grid gap-3">
          <DialogHeader>
            <DialogTitle>Close {d.id} as won't do</DialogTitle>
            <DialogDescription>{d.title}</DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor={field}>Reason</FieldLabel>
            <Textarea
              id={field}
              className="field-sizing-fixed resize-y"
              rows={3}
              maxLength={REASON_MAX}
              value={reason}
              onChange={(e) => (setReason(e.target.value), setError(undefined))}
              placeholder="Why it will not be done"
              aria-invalid={!!error}
              aria-describedby={error ? errId : undefined}
              autoFocus
            />
            {error && <FieldError id={errId}>{error}</FieldError>}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={discard.leave} disabled={busy}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Closing…' : 'Close bead'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteDialog({ d, onFocusBack, onCancel, onDeleted }: { d: BeadDetail; onFocusBack: (e: Event) => void; onCancel: () => void; onDeleted: () => void }) {
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const remove = () => {
    setBusy(true);
    setError(undefined);
    deleteBead(d.id).then(onDeleted, (err) => {
      setBusy(false);
      setError(messageOf(err));
    });
  };
  return (
    <AlertDialog open onOpenChange={(o) => !o && !busy && onCancel()}>
      <AlertDialogContent className={FORCED_EDGE} onCloseAutoFocus={onFocusBack}>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {d.id}?</AlertDialogTitle>
          <AlertDialogDescription>
            <span className="font-medium text-foreground">{d.title}</span> will be deleted. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {error && <Notice kind="error" className="my-0">{error}</Notice>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          {/* It stays until the answer, so a refusal shows here. */}
          <AlertDialogAction variant="destructive" className={DANGER} onClick={(e) => (e.preventDefault(), remove())} disabled={busy}>{busy ? 'Deleting…' : 'Delete bead'}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
