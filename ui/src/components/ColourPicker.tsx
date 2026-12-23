import { EPIC_COLOURS, colourName } from '../../../src/core/epic-colour.ts';
import { CHOICE } from '../lib/look.ts';
import { EpicDot } from './EpicDot.tsx';
import { Field, FieldTitle } from './ui/field.tsx';
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group.tsx';

/** A toggle has no empty value: it is what a second press on the chosen one gives. */
const AUTOMATIC = 'automatic';

/** The Colour field of the New epic and Edit forms. `id` is the epic's, whose automatic colour is known; a new one has none yet. */
export function ColourPicker({ id, value, onChange }: { id?: string; value: string; onChange: (colour: string) => void }) {
  return (
    <Field>
      <FieldTitle>Colour</FieldTitle>
      <ToggleGroup type="single" variant="outline" size="sm" spacing={1} aria-label="Colour" className="w-full flex-wrap" value={value || AUTOMATIC} onValueChange={(v) => v && onChange(v === AUTOMATIC ? '' : v)}>
        <ToggleGroupItem value={AUTOMATIC} className={CHOICE}>
          {id !== undefined && <EpicDot epic={{ id }} />}
          {colourName('')}
        </ToggleGroupItem>
        {EPIC_COLOURS.map((colour) => (
          <ToggleGroupItem key={colour} value={colour} className={CHOICE}>
            <EpicDot epic={{ id: '', colour }} />
            {colourName(colour)}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
    </Field>
  );
}
