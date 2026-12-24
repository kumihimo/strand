import { useEffect, useId, useRef, useState } from 'react';
import type { BranchMode } from '../../../src/core/config.ts';
import type { SettingField } from '../../../src/core/settings.ts';
import { chooseInstalling } from '../api.ts';
import { BRANCH_CHOICES, branchStep, type BranchStep } from '../lib/branches.ts';
import { lineOf } from '../lib/settings.ts';
import type { SettingsStore } from '../useSettings.ts';
import type { Tools } from '../useTools.ts';
import { InstallOffer, InstallProgress } from './InstallTool.tsx';
import { Notice } from './Notice.tsx';
import { Saved } from './SettingField.tsx';
import { Badge } from './ui/badge.tsx';
import { Field, FieldContent, FieldDescription, FieldError, FieldLabel, FieldLegend, FieldSet, FieldTitle } from './ui/field.tsx';
import { RadioGroup, RadioGroupItem } from './ui/radio-group.tsx';

export type Branches = {
  field: SettingField;
  tools: Tools;
  shown: BranchMode;
  step: BranchStep;
  pick: (v: BranchMode) => void;
};

/** The choice of how branches are made, saved as it is pressed. One state for Tools, which has it in a first run, and Git and pull requests. */
export function useBranches(field: SettingField | undefined, tools: Tools, { touched }: Pick<SettingsStore, 'touched'>, save: (v: BranchMode) => Promise<void>, onError: (e: unknown) => void): Branches | undefined {
  const [picked, setPicked] = useState<BranchMode>();
  const [saving, setSaving] = useState(false);
  const current = field?.effective as BranchMode | undefined;
  const { setup, install } = tools;
  const step: BranchStep = current ? branchStep(current, picked, setup) : {};

  const store = (v: BranchMode) => {
    setSaving(true);
    save(v)
      .catch(() => undefined) // the page has said why
      .finally(() => {
        setSaving(false);
        // A newer pick stays, and is saved next.
        setPicked((p) => (p === v ? undefined : p));
      });
  };
  useEffect(() => {
    if (step.save && !saving) store(step.save);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step.save, saving]);

  // Back on the page: GitButler was picked and its install began, so it is still the pick. Read once, as the page opens.
  const opened = useRef(false);
  useEffect(() => {
    if (!setup || !current || opened.current) return;
    opened.current = true;
    if (setup.install?.chosen && current !== 'gitbutler') setPicked((p) => p ?? 'gitbutler');
  }, [setup, current]);

  if (!field || !current) return undefined;
  const pick = (v: BranchMode) => {
    const installing = install?.tool === 'but' && install.state !== 'done';
    touched('branches');
    if (v !== current || saving) setPicked(v);
    else {
      setPicked(undefined);
      // The server would save GitButler when its install succeeds: this takes that back.
      if (installing) store(v);
    }
    if (v === 'gitbutler' && installing && install.state === 'running') chooseInstalling().catch(onError);
  };
  return { field, tools, shown: picked ?? current, step, pick };
}

/** Git worktrees or GitButler, with the offer of a missing GitButler once it is picked. */
export function BranchChoice({ branches, store }: { branches: Branches; store: SettingsStore }) {
  const { field, tools, shown, step, pick } = branches;
  const error = store.errors.branches;
  const id = useId();
  // Not while it saves: a disabled button loses the keyboard focus.
  const fixed = field.envVar !== undefined;
  const install = tools.install?.tool === 'but' ? tools.install : undefined;
  return (
    <FieldSet className="gap-2" data-testid="branches">
      <FieldLegend variant="label" id={`${id}-name`} className="mb-2">Branches</FieldLegend>
      <RadioGroup value={shown} onValueChange={(v) => pick(v as BranchMode)} disabled={fixed} aria-labelledby={`${id}-name`} aria-describedby={error ? `${id}-error ${id}-note` : `${id}-note`} className="sm:grid-cols-2">
        {BRANCH_CHOICES.map((c, i) => (
          // Windows' contrast themes drop the colours that mark the one chosen, so there it has a thick border.
          <FieldLabel key={c.value} htmlFor={`${id}-${c.value}`} className="forced-colors:has-data-checked:border-3! forced-colors:has-data-checked:border-[Highlight]!">
            <Field orientation="horizontal" data-disabled={fixed || undefined}>
              <FieldContent>
                <FieldTitle>
                  {c.title}
                  {i === 0 && <Badge variant="secondary">Default</Badge>}
                </FieldTitle>
                <FieldDescription>{c.line}</FieldDescription>
              </FieldContent>
              <RadioGroupItem value={c.value} id={`${id}-${c.value}`} />
            </Field>
          </FieldLabel>
        ))}
      </RadioGroup>
      <FieldDescription id={`${id}-note`}>
        {lineOf(field)} <Saved on={store.saved.includes('branches')} saving={'branches' in store.saving} />
      </FieldDescription>
      {error && <FieldError id={`${id}-error`}>{error}</FieldError>}
      {step.note && <Notice kind="warning" className="my-0">{step.note}</Notice>}
      {step.but && (
        <div>
          {step.but.note && <p className="mt-1 text-sm">{step.but.note}</p>}
          {install && install.state !== 'done' && <InstallProgress install={install} offer={step.but.offer} />}
          {step.but.install && install?.state !== 'running' && <InstallOffer offer={step.but.offer!} tools={tools} choose />}
        </div>
      )}
    </FieldSet>
  );
}
