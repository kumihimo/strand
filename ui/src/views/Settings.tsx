import { useEffect, useMemo, useState } from 'react';
import type { SettingField } from '../../../src/core/settings.ts';
import { ApiError, getSettings, saveSettings, type Settings } from '../api.ts';
import { notifyChanged } from '../changes.ts';
import { useDirty } from '../useDirty.ts';
import { useTools } from '../useTools.ts';
import { BranchChoice, useBranches } from '../components/BranchChoice.tsx';
import { Loading, Notice } from '../components/Notice.tsx';
import { Button } from '../components/ui/button.tsx';
import { Card, CardContent } from '../components/ui/card.tsx';
import { Field, FieldContent, FieldDescription, FieldError, FieldGroup, FieldLabel } from '../components/ui/field.tsx';
import { Input } from '../components/ui/input.tsx';
import { NativeSelect, NativeSelectOption } from '../components/ui/native-select.tsx';
import { Switch } from '../components/ui/switch.tsx';
import { SWITCH } from '../lib/look.ts';
import { SETTING_GROUPS as GROUPS, SWITCH_GROUP, draftOf, hintsOf, patchOf, placeholderOf, redraft } from '../lib/settings.ts';
import { SetupView } from './Setup.tsx';
import { useApi } from '../useApi.ts';

const idOf = (key: string) => `set-${key.replace('.', '-')}`;

function Control({ f, value, onChange, error }: { f: SettingField; value: string; onChange: (v: string) => void; error?: string }) {
  const id = idOf(f.key);
  const describedBy = [error ? `${id}-err` : '', hintsOf(f).length ? `${id}-hint` : ''].filter(Boolean).join(' ') || undefined;
  const common = { id, disabled: !!f.envVar, 'aria-invalid': error ? true : undefined, 'aria-describedby': describedBy };
  if (f.kind === 'choice') {
    return (
      <NativeSelect className="w-full" {...common} value={value} onChange={(e) => onChange(e.target.value)}>
        <NativeSelectOption value="">{f.effective !== undefined && !f.file ? `Default (${String(f.effective)})` : 'Default'}</NativeSelectOption>
        {(f.choices ?? []).map((c) => <NativeSelectOption key={c} value={c}>{c}</NativeSelectOption>)}
      </NativeSelect>
    );
  }
  return (
    <Input
      {...common}
      type={f.kind === 'number' ? 'number' : 'text'}
      inputMode={f.kind === 'number' ? 'numeric' : undefined}
      spellCheck={false}
      className={f.kind === 'path' || f.kind === 'url' ? 'font-mono text-xs' : undefined}
      value={value}
      placeholder={placeholderOf(f)}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

/** A setting that is on or off, saved as it is pressed. */
function OnOff({ f, onSave }: { f: SettingField; onSave: (v: 'on' | 'off') => Promise<void> }) {
  const id = idOf(f.key);
  const hints = hintsOf(f);
  const [saving, setSaving] = useState<boolean>();
  return (
    <Field orientation="horizontal">
      <Switch
        id={id}
        className={SWITCH}
        checked={saving ?? f.effective === 'on'}
        disabled={!!f.envVar}
        aria-describedby={hints.length ? `${id}-hint` : undefined}
        onCheckedChange={(on) => {
          if (saving !== undefined) return;
          setSaving(on);
          void onSave(on ? 'on' : 'off').finally(() => setSaving(undefined));
        }}
      />
      <FieldContent>
        <FieldLabel htmlFor={id}>{f.label}</FieldLabel>
        {hints.length > 0 && <FieldDescription id={`${id}-hint`}>{hints.join(' ')}</FieldDescription>}
      </FieldContent>
    </Field>
  );
}

export function SettingsView({ onError, onDirty }: { onError: (e: unknown) => void; onDirty: (dirty: boolean) => void }) {
  const { data } = useApi(getSettings, 'settings', onError);
  const [current, setCurrent] = useState<Settings>();
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<string>();

  useEffect(() => {
    if (!data) return;
    setCurrent(data);
    setDraft(draftOf(data.fields));
  }, [data]);

  const patch = useMemo(() => (current ? patchOf(current.fields, draft) : {}), [current, draft]);
  const changed = Object.keys(patch).length > 0;
  useDirty(changed, onDirty);

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!changed || saving) return;
    setSaving(true);
    setSaved(undefined);
    try {
      const next = await saveSettings(patch);
      setCurrent(next);
      setDraft(draftOf(next.fields));
      setErrors({});
      setSaved(`Saved to ${next.path}`);
      notifyChanged();
    } catch (err) {
      if (err instanceof ApiError && err.fields && Object.keys(err.fields).length) setErrors(err.fields);
      else onError(err);
    } finally {
      setSaving(false);
    }
  };

  const tools = useTools(onError);
  // Saved as it is pressed, so the rest of the form keeps what is typed in it.
  const saveNow = async (key: string, v: string) => {
    const next = await saveSettings({ [key]: v });
    if (current) setDraft((d) => redraft(current.fields, next.fields, d));
    setCurrent(next);
  };
  const branches = useBranches(current?.fields.find((f) => f.key === 'branches'), tools, async (v) => {
    try {
      await saveNow('branches', v);
      tools.refresh();
      notifyChanged();
    } catch (err) {
      onError(err);
      throw err;
    }
  }, onError);

  const byKey = new Map((current?.fields ?? []).map((f) => [f.key, f]));

  return (
    <section aria-label="Settings" aria-busy={!current} className="max-w-3xl">
      <h2 className="mb-3 text-lg font-semibold">Settings</h2>
      <SetupView tools={tools} branches={branches} />
      <h3 className="mb-1 text-base font-semibold">Configuration</h3>
      <p className="mb-3.5 text-muted-foreground">
        Saved to <code className="font-mono text-xs">{current?.path ?? 'config.json'}</code>. An empty field uses the default shown in it.
      </p>
      {!current && <Loading />}
      {current && (
        <form onSubmit={save} noValidate>
          {GROUPS.map(([title, keys]) => (
            <Card key={title} className="mb-3 gap-0 py-3">
              <CardContent className="px-4">
                <h3 className="mb-2 text-sm font-semibold">{title}</h3>
                {title === SWITCH_GROUP && <p className="mb-3 text-muted-foreground">Shown on the desktop with the bead's id and title. Each switch is saved as you press it.</p>}
                <FieldGroup className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  {keys.map((key) => {
                    const f = byKey.get(key);
                    if (!f) return null;
                    if (title === SWITCH_GROUP) return <div key={key} className="sm:col-span-2"><OnOff f={f} onSave={(v) => saveNow(key, v).catch(onError)} /></div>;
                    if (key === 'branches') return branches && <div key={key} className="sm:col-span-2"><BranchChoice branches={branches} at="settings" /></div>;
                    const id = idOf(key);
                    const hints = hintsOf(f);
                    return (
                      <Field key={key} className={f.kind === 'path' || f.kind === 'url' ? 'sm:col-span-2' : undefined}>
                        <FieldLabel htmlFor={id}>{f.label}</FieldLabel>
                        <Control
                          f={f}
                          value={draft[key] ?? ''}
                          error={errors[key]}
                          onChange={(v) => {
                            setDraft((d) => ({ ...d, [key]: v }));
                            setSaved(undefined);
                          }}
                        />
                        {errors[key] && <FieldError id={`${id}-err`}>{f.label} {errors[key]}.</FieldError>}
                        {hints.length > 0 && <FieldDescription id={`${id}-hint`}>{hints.join(' ')}</FieldDescription>}
                      </Field>
                    );
                  })}
                </FieldGroup>
                {title === 'Git and forge' && (
                  <p className="mt-2 text-xs text-muted-foreground">
                    Gitea token: {current.giteaToken ? 'in use' : 'none in use'}. It is kept in the OS keychain, not here.
                  </p>
                )}
              </CardContent>
            </Card>
          ))}
          <div className="flex items-center gap-3">
            <Button type="submit" disabled={!changed || saving}>{saving ? 'Saving…' : 'Save'}</Button>
            <Button
              type="button"
              variant="outline"
              disabled={!changed || saving}
              onClick={() => {
                setDraft(draftOf(current.fields));
                setErrors({});
              }}
            >
              Discard changes
            </Button>
            {saved && <span role="status" className="text-xs text-muted-foreground">{saved}</span>}
          </div>
          {Object.keys(errors).length > 0 && (
            <Notice kind="error" className="mt-3">Nothing was saved. Fix the fields marked above.</Notice>
          )}
        </form>
      )}
    </section>
  );
}
