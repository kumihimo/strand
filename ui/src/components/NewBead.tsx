import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { cn } from 'cn';
import type { Epic } from '../../../src/cockpit/model.ts';
import type { ContainerKind } from '../../../src/core/container-rules.ts';
import { defaultSpecFormat } from '../../../src/core/spec.ts';
import { createBead, getEpics, getRepos, refreshRepos } from '../api.ts';
import { CONTAINER_FIELDS, hasField, parentOptions } from '../lib/containers.ts';
import { ApiError } from '../lib/errors.ts';
import {
  ACCEPTANCE_PLACEHOLDER,
  DESCRIPTION_PLACEHOLDER,
  NEEDS_PRIMARY,
  NO_PARENT_OPTION,
  NO_PRIMARY,
  NO_REPO_NOTE,
  emptyForm,
  filterRepos,
  formTouched,
  lacksPrimary,
  makePrimary,
  PRIORITIES,
  TITLE_MAX,
  toggleRepo,
  TYPE_GROUPS,
  validateNewBead,
  type NewBeadErrors,
  type NewBeadForm,
} from '../lib/views.ts';
import { ColourPicker } from './ColourPicker.tsx';
import { MilestonePicker } from './MilestonePicker.tsx';
import { Loading } from './Notice.tsx';
import { Pill } from './Pill.tsx';
import { Button } from './ui/button.tsx';
import { Checkbox } from './ui/checkbox.tsx';
import { Dialog, DialogContent, DialogFooter, DialogTitle } from './ui/dialog.tsx';
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldTitle } from './ui/field.tsx';
import { Input } from './ui/input.tsx';
import { Label } from './ui/label.tsx';
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from './ui/native-select.tsx';
import { ScrollArea } from './ui/scroll-area.tsx';
import { Textarea } from './ui/textarea.tsx';
import { useDirty } from '../useDirty.ts';
import { LONG_FORM, LONG_FORM_BODY, SCROLL_LIST } from '../lib/look.ts';
import { focusField, showFocused } from '../fieldInView.ts';
import { useDiscard } from './useDiscard.tsx';

type P = {
  /** New epic and New milestone are this form with the type set and only the fields that apply. */
  what: ContainerKind | 'bead';
  onClose: () => void;
  onCreated: (id: string) => void;
  /** The form holds typed text. */
  onDirty: (dirty: boolean) => void;
};

/** The fields that can be wrong, from the top, with their ids. */
const FIELDS = [['title', 'nb-title'], ['type', 'nb-type'], ['priority', 'nb-pri'], ['parent', 'nb-parent'], ['due', 'nb-due'], ['repos', 'nb-repos']] as const satisfies [keyof NewBeadErrors, string][];

const messageOf = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

/**
 * The Repos control: the workspace repos with a filter, any number ticked. The first ticked is the primary
 * repo (the session's folder); the others are context folders. Used by the New bead and Edit forms.
 */
export function RepoPicker({ id, value, onChange, error }: { id: string; value: string[]; onChange: (repos: string[]) => void; error?: string }) {
  const [repos, setRepos] = useState<string[]>();
  const [loadError, setLoadError] = useState<string>();
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    getRepos().then(
      (r) => live && setRepos(r.repos),
      (e) => live && setLoadError(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, []);

  const refresh = () => {
    setBusy(true);
    refreshRepos()
      .then(
        (r) => (setRepos(r.repos), setLoadError(undefined)),
        (e) => setLoadError(messageOf(e)),
      )
      .finally(() => setBusy(false));
  };

  // A ticked repo stays listed even when it is not in the workspace list (a folder that has gone).
  const ticked = value.filter((r) => r !== NO_PRIMARY);
  const all = [...ticked.filter((r) => !(repos ?? []).includes(r)), ...(repos ?? [])];
  const shown = filterRepos(all, query);
  // Enter in the filter box must not submit the form around it.
  return (
    <div className="flex flex-col gap-1.5 rounded-lg border px-2 py-1.5" role="group" aria-labelledby={`${id}-lbl`} aria-describedby={error ? `${id}-err` : undefined}>
      <div className="flex items-center gap-1.5">
        <Input
          id={id}
          type="search"
          className="h-7 flex-1"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
          placeholder="Filter repos"
          aria-label="Filter repos"
        />
        {/* No tooltip: in a dialog an open one takes the first Esc. */}
        <Button type="button" variant="outline" size="xs" disabled={busy} onClick={refresh}>
          {busy ? 'Reading…' : 'Refresh'}
        </Button>
      </div>
      {loadError && <FieldError>Repos unavailable: {loadError}</FieldError>}
      {!repos && !loadError && <Loading>Loading repos…</Loading>}
      <ScrollArea type="auto" className={cn(SCROLL_LIST, 'max-h-[150px]')}>
        <ul className="relative pr-2.5 pb-1.5">
          {shown.map((r) => {
            const on = ticked.includes(r);
            const primary = value[0] === r;
            return (
              <li key={r} className="flex items-center gap-1.5 py-px text-xs">
                <Label className="min-w-0 flex-1 gap-1.5 font-mono text-xs leading-normal font-normal [overflow-wrap:anywhere]">
                  <Checkbox checked={on} onCheckedChange={() => onChange(toggleRepo(value, r))} />
                  {r}
                </Label>
                {primary && <Pill>primary</Pill>}
                {on && !primary && (
                  <Button type="button" variant="outline" size="xs" onClick={() => onChange(makePrimary(value, r))}>
                    Make primary
                  </Button>
                )}
              </li>
            );
          })}
          {repos && shown.length === 0 && <li className="text-muted-foreground">No repo matches.</li>}
        </ul>
      </ScrollArea>
      {ticked.length === 0 && <FieldDescription className="text-warning">{NO_REPO_NOTE}</FieldDescription>}
      {lacksPrimary(value) && !error && <FieldDescription className="text-warning">{NEEDS_PRIMARY}</FieldDescription>}
      {error && <FieldError id={`${id}-err`}>{error}</FieldError>}
    </div>
  );
}

/**
 * The New bead, New epic and New milestone dialog: focus starts on the title and is kept inside (Radix); Enter submits;
 * Esc, Cancel and the X close it, and ask first once a field was changed.
 * The caller restores focus on close.
 */
export function NewBead({ what, onClose, onCreated, onDirty }: P) {
  const fixed = what === 'bead' ? undefined : what;
  const [form, setForm] = useState<NewBeadForm>(() => emptyForm(fixed));
  const has = (k: keyof NewBeadForm): boolean => (fixed ? CONTAINER_FIELDS[fixed].includes(k) : hasField(form.type, k));
  const touched = formTouched(form, fixed);
  const [errors, setErrors] = useState<NewBeadErrors>({});
  const [serverError, setServerError] = useState<string>();
  const [busy, setBusyState] = useState(false);
  const busyRef = useRef(false);
  const setBusy = (b: boolean) => {
    busyRef.current = b;
    setBusyState(b);
  };
  const [epics, setEpics] = useState<Epic[]>();
  const [epicsError, setEpicsError] = useState<string>();
  const titleRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    getEpics().then(
      (e) => live && setEpics(e),
      (e) => live && setEpicsError(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, []);

  const set = <K extends keyof NewBeadForm>(k: K, v: NewBeadForm[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setErrors((e) => ({ ...e, [k]: undefined }));
    setServerError(undefined);
  };

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (busyRef.current) return;
    const v = validateNewBead(form);
    if ('errors' in v) {
      setErrors(v.errors);
      const first = FIELDS.find(([k]) => v.errors[k]);
      if (first) focusField(first[1]);
      return;
    }
    setBusy(true);
    createBead(v.ok).then(
      (b) => onCreated(b.id),
      (err) => {
        setBusy(false);
        setServerError(messageOf(err));
      },
    );
  };

  const onKey = (e: KeyboardEvent) => {
    // Enter in a <select> does not submit a form natively; make it consistent with the text fields.
    if (e.key === 'Enter' && e.target instanceof HTMLSelectElement) {
      e.preventDefault();
      submit();
      return;
    }
  };

  const discard = useDiscard(touched, onClose);
  useDirty(touched, onDirty);

  const err = (k: keyof NewBeadErrors, id: string) => (errors[k] ? <FieldError id={id}>{errors[k]}</FieldError> : null);

  return (
    <Dialog open onOpenChange={(o) => !o && !busyRef.current && discard.leave()}>
      <DialogContent
        className="flex max-h-[94vh] flex-col overflow-clip sm:max-w-[600px] forced-colors:border"
        aria-describedby={undefined}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          titleRef.current?.focus();
        }}
        // While a create is in flight the dialog cannot be dismissed: the bead is being made either way.
        onEscapeKeyDown={(e) => {
          e.preventDefault();
          if (!busyRef.current) discard.leave();
        }}
        // A click outside closes only an untouched form.
        onInteractOutside={(e) => (busyRef.current || touched) && e.preventDefault()}
      >
        <form aria-busy={busy} onSubmit={submit} onKeyDown={onKey} onFocus={discard.onFocus} noValidate className={LONG_FORM}>
          <DialogTitle className="mb-3 flex-none">
            New {what} {!fixed && <span className="font-mono text-xs font-normal text-muted-foreground">bd create</span>}
          </DialogTitle>

          <div className={LONG_FORM_BODY} data-form-body onFocus={showFocused}>
            <FieldGroup className="gap-3">
              <Field>
                <FieldLabel htmlFor="nb-title">Title</FieldLabel>
                <Input
                  id="nb-title"
                  ref={titleRef}
                  value={form.title}
                  onChange={(e) => set('title', e.target.value)}
                  placeholder={fixed === 'milestone' ? 'MVP' : fixed ? 'What the beads in it add up to' : 'What needs doing'}
                  maxLength={TITLE_MAX}
                  aria-invalid={!!errors.title}
                  aria-describedby={errors.title ? 'nb-title-err' : undefined}
                />
                {err('title', 'nb-title-err')}
              </Field>

              <Field>
                <FieldLabel htmlFor="nb-desc">Story (optional)</FieldLabel>
                <Textarea
                  id="nb-desc"
                  className="field-sizing-fixed resize-y"
                  value={form.description}
                  onChange={(e) => set('description', e.target.value)}
                  rows={3}
                  placeholder={fixed ? undefined : DESCRIPTION_PLACEHOLDER}
                />
              </Field>

              {has('acceptance') && (
                <Field>
                  <FieldLabel htmlFor="nb-accept">Acceptance criteria (optional, free text for now)</FieldLabel>
                  <Textarea
                    id="nb-accept"
                    className="field-sizing-fixed resize-y font-mono text-xs md:text-xs"
                    value={form.acceptance}
                    onChange={(e) => set('acceptance', e.target.value)}
                    rows={4}
                    spellCheck={false}
                    placeholder={ACCEPTANCE_PLACEHOLDER}
                    aria-describedby="nb-accept-note"
                  />
                  <FieldDescription id="nb-accept-note">Approve spec needs the story line and one criterion per line in the form shown.</FieldDescription>
                </Field>
              )}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {!fixed && (
                  <>
                    <Field>
                      <FieldLabel htmlFor="nb-type">Type</FieldLabel>
                      <NativeSelect className="w-full" id="nb-type" value={form.type} onChange={(e) => set('type', e.target.value)} aria-invalid={!!errors.type}>
                        {TYPE_GROUPS.map(([group, types]) => (
                          <NativeSelectOptGroup key={group} label={group}>
                            {types.map((t) => <NativeSelectOption key={t} value={t}>{t}</NativeSelectOption>)}
                          </NativeSelectOptGroup>
                        ))}
                      </NativeSelect>
                      {err('type', 'nb-type-err')}
                    </Field>
                    <Field>
                      <FieldTitle>Spec format</FieldTitle>
                      <FieldDescription><span className="font-mono text-foreground">{defaultSpecFormat(form.type)}</span>, the default for this type. It cannot be chosen yet.</FieldDescription>
                    </Field>
                  </>
                )}
                <Field>
                  <FieldLabel htmlFor="nb-pri">Priority</FieldLabel>
                  <NativeSelect className="w-full" id="nb-pri" value={form.priority} onChange={(e) => set('priority', Number(e.target.value))}>
                    {PRIORITIES.map(([n, label]) => <NativeSelectOption key={n} value={n}>{label}</NativeSelectOption>)}
                  </NativeSelect>
                  {err('priority', 'nb-pri-err')}
                </Field>
                {has('parent') && (
                  <Field>
                    <FieldLabel htmlFor="nb-parent">Parent epic {form.type === 'epic' && '(optional)'}</FieldLabel>
                    <NativeSelect
                      className="w-full"
                      id="nb-parent"
                      value={form.parent}
                      onChange={(e) => set('parent', e.target.value)}
                      disabled={!epics && !epicsError}
                      aria-invalid={!!errors.parent}
                      aria-describedby={errors.parent ? 'nb-parent-err' : undefined}
                    >
                      <NativeSelectOption value="">{NO_PARENT_OPTION}</NativeSelectOption>
                      {parentOptions(epics ?? [], { type: form.type }).map((e) => (
                        <NativeSelectOption key={e.id} value={e.id}>{e.id} {e.title}</NativeSelectOption>
                      ))}
                    </NativeSelect>
                    {err('parent', 'nb-parent-err')}
                    {epicsError && <FieldError>Epics unavailable: {epicsError}</FieldError>}
                  </Field>
                )}
                {has('due') && (
                  <Field>
                    <FieldLabel htmlFor="nb-due">Due date (optional)</FieldLabel>
                    <Input id="nb-due" type="date" value={form.due} onChange={(e) => set('due', e.target.value)} aria-invalid={!!errors.due} aria-describedby={errors.due ? 'nb-due-err' : undefined} />
                    {err('due', 'nb-due-err')}
                  </Field>
                )}
              </div>

              {has('milestone') && (
                <Field>
                  <FieldLabel htmlFor="nb-milestone">Milestone</FieldLabel>
                  <MilestonePicker id="nb-milestone" value={form.milestone} onChange={(m) => set('milestone', m)} />
                </Field>
              )}

              {has('colour') && <ColourPicker value={form.colour} onChange={(c) => set('colour', c)} />}

              {has('repos') && (
                <Field>
                  <FieldLabel id="nb-repos-lbl" htmlFor="nb-repos">Repos (first ticked is the primary)</FieldLabel>
                  <RepoPicker id="nb-repos" value={form.repos} onChange={(r) => set('repos', r)} error={errors.repos} />
                </Field>
              )}
            </FieldGroup>
          </div>

          {/* By the buttons, in view wherever the form is scrolled. */}
          {serverError && <FieldError className="mt-3 max-h-[20vh] flex-none overflow-auto scrollbar-gutter-stable">{serverError}</FieldError>}
          <DialogFooter className="mt-3 flex-none">
            <Button type="button" variant="outline" onClick={discard.leave} disabled={busy}>Cancel</Button>
            <Button type="submit" disabled={busy}>{busy ? 'Creating…' : 'Create'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
