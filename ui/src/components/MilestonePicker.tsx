import { useEffect, useState } from 'react';
import type { MilestoneRef } from '../../../src/cockpit/model.ts';
import { getBoard } from '../api.ts';
import { ApiError } from '../lib/errors.ts';
import { dueText } from '../lib/milestones.ts';
import { FieldError } from './ui/field.tsx';
import { NativeSelect, NativeSelectOption } from './ui/native-select.tsx';

const messageOf = (e: unknown) => (e instanceof ApiError || e instanceof Error ? e.message : String(e));

/**
 * The Milestone select of the New bead and Edit forms: the open milestones in lane order, or none. A closed
 * milestone the bead is already in stays listed, so opening the form does not change it.
 */
export function MilestonePicker({ id, value, onChange }: { id: string; value: string; onChange: (milestone: string) => void }) {
  const [list, setList] = useState<MilestoneRef[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let live = true;
    getBoard().then(
      (b) => live && setList(b.milestones),
      (e) => live && setError(messageOf(e)),
    );
    return () => {
      live = false;
    };
  }, []);
  const shown = (list ?? []).filter((m) => m.status !== 'closed' || m.id === value);
  return (
    <>
      <NativeSelect className="w-full" id={id} value={value} onChange={(e) => onChange(e.target.value)} disabled={!list && !error}>
        <NativeSelectOption value="">No milestone</NativeSelectOption>
        {value && list && !shown.some((m) => m.id === value) && <NativeSelectOption value={value}>{value}</NativeSelectOption>}
        {shown.map((m) => (
          <NativeSelectOption key={m.id} value={m.id}>
            {m.title}
            {m.due ? ` (${dueText(m)!.text})` : ''}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {error && <FieldError>The milestones could not be read. {error}</FieldError>}
    </>
  );
}
