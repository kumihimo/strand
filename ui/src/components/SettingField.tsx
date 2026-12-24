import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import type { SettingField as Setting } from '../../../src/core/settings.ts';
import { CHOSEN, FORCED_EDGE, OPTION, SWITCH } from '../lib/look.ts';
import { CONTROLS, badLine, choiceValue, chosenOf, fileText, lineOf, optionsOf, placeholderOf, typedValue } from '../lib/settings.ts';
import type { SettingsStore } from '../useSettings.ts';
import { Button } from './ui/button.tsx';
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel, FieldTitle } from './ui/field.tsx';
import { Input } from './ui/input.tsx';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select.tsx';
import { Switch } from './ui/switch.tsx';
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group.tsx';

/** A save is said to run once it takes this long. */
const MOMENT_MS = 500;

/** Says quietly that a setting was saved, or is still being saved. Always there, so a screen reader hears the word come. */
export function Saved({ on, saving = false }: { on: boolean; saving?: boolean }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!saving) return setSlow(false);
    const t = setTimeout(() => setSlow(true), MOMENT_MS);
    return () => clearTimeout(t);
  }, [saving]);
  return <span role="status" className="text-xs font-normal text-muted-foreground">{saving ? slow && 'Saving…' : on && 'Saved.'}</span>;
}

/** One of a few short choices, as a value: a screen reader hears a radio button and its place in the group. */
export function ToggleField({ label, line, error, saved = false, saving, options, value, disabled, onPick }: { label: string; line?: string; error?: string; saved?: boolean; saving?: boolean; options: readonly { value: string; name: string }[]; value: string; disabled?: boolean; onPick: (v: string) => void }) {
  const id = useId();
  return (
    <Row title={<FieldTitle id={`${id}-name`}>{label}</FieldTitle>} id={id} line={line} error={error} saved={saved} saving={saving}>
      <ToggleGroup type="single" variant="outline" spacing={1} className="flex-wrap" value={value} disabled={disabled} aria-labelledby={`${id}-name`} aria-describedby={describedBy(id, line, error)} onValueChange={(v) => v && v !== value && onPick(v)}>
        {options.map((o) => (
          <ToggleGroupItem key={o.value} value={o.value} className={CHOSEN}>{o.name}</ToggleGroupItem>
        ))}
      </ToggleGroup>
    </Row>
  );
}

const describedBy = (id: string, line?: string, error?: string) => [error && `${id}-error`, line && `${id}-line`].filter(Boolean).join(' ') || undefined;

/** The name and its line at the left, the control at the right, or under them where there is no room. */
function Row({ title, id, line, error, saved, saving, narrow, children }: { title: ReactNode; id: string; line?: string; error?: string; saved: boolean; saving?: boolean; narrow?: boolean; children: ReactNode }) {
  return (
    <Field orientation={narrow ? 'horizontal' : 'responsive'} className={narrow ? 'has-[>[data-slot=field-content]]:items-center' : '@md/field-group:has-[>[data-slot=field-content]]:items-center'}>
      <FieldContent>
        <div className="flex flex-wrap items-baseline gap-x-2">{title}<Saved on={saved} saving={saving} /></div>
        {line && <FieldDescription id={`${id}-line`}>{line}</FieldDescription>}
        {error && <FieldError id={`${id}-error`}>{error}</FieldError>}
      </FieldContent>
      {children}
    </Field>
  );
}

type P = {
  f: Setting;
  store: SettingsStore;
  giteaToken: boolean;
  /** What is typed and not saved. */
  typed?: string;
  onType: (text: string | undefined) => void;
};

/** A setting with its name, its line, its error and the control `CONTROLS` gives it. */
export function SettingField(p: P) {
  const control = CONTROLS[p.f.key];
  return (
    <div data-setting={p.f.key}>
      {control === 'switch' && <OnOff {...p} />}
      {control === 'toggle' && <Toggle {...p} />}
      {control === 'dropdown' && <Dropdown {...p} />}
      {control === 'model' && <Model {...p} />}
      {control === 'text' && <Text {...p} />}
    </div>
  );
}

/** Why the last save was refused, else what is wrong with the value of the file. */
const errorOf = (f: Setting, store: SettingsStore): string | undefined => store.errors[f.key] ?? badLine(f);

/** What the three kinds of choice share: each is saved as it is made. */
const choice = ({ f, store, giteaToken }: P) => ({
  line: lineOf(f, giteaToken),
  error: errorOf(f, store),
  saved: store.saved.includes(f.key),
  saving: f.key in store.saving,
  value: store.saving[f.key] ?? chosenOf(f),
  disabled: f.envVar !== undefined,
  pick: (v: string) => void store.save({ [f.key]: choiceValue(f, v) }, { [f.key]: v }),
});

function OnOff(p: P) {
  const { f, store } = p;
  const id = useId();
  const { line, error, saved, saving, disabled } = choice(p);
  return (
    <Row title={<FieldLabel htmlFor={id}>{f.label}</FieldLabel>} id={id} line={line} error={error} saved={saved} saving={saving} narrow>
      <Switch
        id={id}
        className={SWITCH}
        checked={(store.saving[f.key] ?? f.effective) === 'on'}
        disabled={disabled}
        aria-describedby={describedBy(id, line, error)}
        onCheckedChange={(on) => void store.save({ [f.key]: on ? 'on' : 'off' })}
      />
    </Row>
  );
}

function Toggle(p: P) {
  const { pick, ...c } = choice(p);
  return <ToggleField label={p.f.label} options={optionsOf(p.f)} {...c} onPick={pick} />;
}

/** One more choice, which is no value: `on` while it is the one shown. */
type More = { value: string; name: string; on: boolean; pick: () => void; left: () => void };

/** Nothing is picked before it is pressed, or Enter or Space in the open list: a key on the closed one only opens it. */
function Dropdown(p: P & { more?: More; trigger?: Ref<HTMLButtonElement> }) {
  const { f, store, more, trigger } = p;
  const id = useId();
  const [open, setOpen] = useState(false);
  const { line, error: any, saved, saving, value, disabled, pick } = choice(p);
  const error = more?.on ? undefined : any;
  return (
    <Row title={<FieldLabel htmlFor={id}>{f.label}</FieldLabel>} id={id} line={line} error={error} saved={saved} saving={saving}>
      <Select
        open={open}
        onOpenChange={setOpen}
        value={more?.on ? more.value : value}
        disabled={disabled}
        onValueChange={(v) => {
          if (more && v === more.value) return more.pick();
          more?.left();
          if (v !== value) pick(v);
        }}
      >
        <SelectTrigger
          ref={trigger}
          id={id}
          className="min-w-52"
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(id, line, error)}
          onKeyDown={(e) => {
            // Radix would pick, and so save, the choice that starts with the letter.
            if (e.key.length !== 1 || e.key === ' ' || e.ctrlKey || e.altKey || e.metaKey) return;
            e.preventDefault();
            setOpen(true);
          }}
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent className={FORCED_EDGE}>
          {optionsOf(f, more ? store.models : []).map((o) => <SelectItem key={o.value} value={o.value} className={OPTION}>{o.name}</SelectItem>)}
          {more && <SelectItem value={more.value} className={OPTION}>{more.name}</SelectItem>}
        </SelectContent>
      </Select>
    </Row>
  );
}

/** Not the name of a model: those have no space. */
const OTHER = 'another model';

/** The models Claude Code has a name for, and a field for the id of any other. An id that was typed and not saved stays, whatever is picked. */
function Model(p: P) {
  const { f, store, typed, onType } = p;
  const [other, setOther] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOther(false);
    // The field goes, and the focus with it where it had that.
    if (box.current?.contains(document.activeElement)) trigger.current?.focus();
  };
  return (
    <div ref={box} className="flex flex-col gap-3">
      <Dropdown {...p} trigger={trigger} more={{ value: OTHER, name: 'Other…', on: other, pick: () => (setOther(true), store.touched(f.key)), left: () => setOther(false) }} />
      {(other || typed?.trim()) && (
        <Text
          {...p}
          label="Model id"
          line="The full id, as Claude Code takes it."
          error={other ? store.errors[f.key] : ''}
          saved={false}
          onType={(text) => {
            if (text !== undefined) setOther(true);
            onType(text);
          }}
          onSave={() => setOther(true)}
          onDone={close}
        />
      )}
    </div>
  );
}

/** The part of a text field that is typed in. One that a variable sets is only read, and does not look like a field to fill in. */
function TextInput({ f, id, input, text, line, error, onChange }: { f: Setting; id: string; input?: Ref<HTMLInputElement>; text: string; line?: string; error?: string; onChange: (text: string) => void }) {
  return (
    <Input
      ref={input}
      id={id}
      className={`read-only:border-dashed read-only:bg-transparent! ${f.kind === 'number' ? 'w-24' : `min-w-48 grow basis-auto ${f.kind === 'text' ? 'max-w-80' : 'font-mono text-xs md:text-xs'}`}`}
      inputMode={f.kind === 'number' ? 'numeric' : undefined}
      type="text"
      spellCheck={false}
      autoComplete="off"
      value={text}
      placeholder={placeholderOf(f)}
      readOnly={f.envVar !== undefined}
      aria-invalid={error ? true : undefined}
      aria-describedby={describedBy(id, line, error)}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

const isChanged = (f: Setting, typed: string | undefined): typed is string => typed !== undefined && typed !== fileText(f);

/** Text, a number, a path or an address. Save and Discard come with the first change. */
function Text({ f, store, giteaToken, typed, onType, label = f.label, line = lineOf(f, giteaToken), error = errorOf(f, store), saved = store.saved.includes(f.key), onSave, onDone }: P & { label?: string; line?: string; error?: string; saved?: boolean; onSave?: () => void; /** What was typed is saved or discarded. */ onDone?: () => void }) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const changed = isChanged(f, typed);
  const busy = f.key in store.saving;
  const latest = useRef(typed);
  latest.current = typed;
  const save = async () => {
    if (!changed || busy) return;
    // The buttons go once it is saved.
    input.current?.focus();
    onSave?.();
    if (!(await store.save({ [f.key]: typedValue(f, typed) }, { [f.key]: typed }))) return;
    // What was typed meanwhile stays.
    if (latest.current !== typed) return;
    onType(undefined);
    onDone?.();
  };
  return (
    <Field>
      <FieldContent>
        <div className="flex flex-wrap items-baseline gap-x-2"><FieldLabel htmlFor={id}>{label}</FieldLabel><Saved on={saved} /></div>
        {line && <FieldDescription id={`${id}-line`}>{line}</FieldDescription>}
      </FieldContent>
      <form noValidate className="flex flex-wrap gap-2" onSubmit={(e) => (e.preventDefault(), void save())}>
        <TextInput f={f} id={id} input={input} text={typed ?? fileText(f)} line={line} error={error} onChange={(text) => (store.touched(f.key), onType(text))} />
        {changed && (
          <SaveOrDiscard
            busy={busy}
            onDiscard={() => {
              input.current?.focus();
              store.touched(f.key);
              onType(undefined);
              onDone?.();
            }}
          />
        )}
      </form>
      {error && <FieldError id={`${id}-error`}>{error}</FieldError>}
    </Field>
  );
}

function SaveOrDiscard({ busy, onDiscard }: { busy: boolean; onDiscard: () => void }) {
  return (
    <>
      <Button type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={onDiscard}>Discard</Button>
    </>
  );
}

/** Several text fields with one Save. */
export function TextFields({ fields, store, typed, onType }: { fields: readonly Setting[]; store: SettingsStore; typed: Readonly<Record<string, string | undefined>>; onType: (key: string, text: string | undefined) => void }) {
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const changed = fields.filter((f) => isChanged(f, typed[f.key]));
  const busy = fields.some((f) => f.key in store.saving);
  const latest = useRef(typed);
  latest.current = typed;
  // The buttons go, and the focus with them.
  const keep = () => {
    if (!(document.activeElement instanceof HTMLInputElement)) form.current?.querySelector<HTMLInputElement>(`[data-setting="${CSS.escape(changed[0]!.key)}"] input`)?.focus();
  };
  const save = async () => {
    if (!changed.length || busy) return;
    keep();
    const sent = Object.fromEntries(changed.map((f) => [f.key, typed[f.key]!]));
    if (!(await store.save(Object.fromEntries(changed.map((f) => [f.key, typedValue(f, sent[f.key]!)])), sent))) return;
    for (const k of Object.keys(sent)) if (latest.current[k] === sent[k]) onType(k, undefined);
  };
  return (
    <form ref={form} noValidate onSubmit={(e) => (e.preventDefault(), void save())}>
      <FieldGroup>
        {fields.map((f) => {
          const [own, line, error] = [`${id}-${f.key}`, lineOf(f), errorOf(f, store)];
          return (
            <div key={f.key} data-setting={f.key}>
              <Field>
                <FieldContent>
                  <div className="flex flex-wrap items-baseline gap-x-2"><FieldLabel htmlFor={own}>{f.label}</FieldLabel><Saved on={store.saved.includes(f.key)} /></div>
                  {line && <FieldDescription id={`${own}-line`}>{line}</FieldDescription>}
                </FieldContent>
                <TextInput f={f} id={own} text={typed[f.key] ?? fileText(f)} line={line} error={error} onChange={(text) => (store.touched(f.key), onType(f.key, text))} />
                {error && <FieldError id={`${own}-error`}>{error}</FieldError>}
              </Field>
            </div>
          );
        })}
        {changed.length > 0 && (
          <div className="flex flex-wrap gap-2">
            <SaveOrDiscard
              busy={busy}
              onDiscard={() => {
                keep();
                for (const f of changed) {
                  store.touched(f.key);
                  onType(f.key, undefined);
                }
              }}
            />
          </div>
        )}
      </FieldGroup>
    </form>
  );
}
