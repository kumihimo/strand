import type { ComponentProps } from 'react';
import { cn } from 'cn';
import type { EpicRef } from '../../../src/core/epic-colour.ts';
import { epicColour } from '../lib/lanes.ts';
import { BeadHover } from './BeadHover.tsx';
import { Badge } from './ui/badge.tsx';

type Coloured = Pick<EpicRef, 'id' | 'colour'>;

// Contrast themes of Windows drop backgrounds. The colour is all these show, so they keep it.
const KEEP = 'forced-color-adjust-none';

/** The epic's colour as a small dot, beside its name. The same room is left for a bead with no epic. */
export function EpicDot({ epic }: { epic?: Coloured }) {
  return <span aria-hidden="true" data-epic-dot={epic?.id} className={`inline-block size-2.5 shrink-0 rounded-full ${KEEP}`} style={{ background: epicColour(epic) }} />;
}

/** The dot where nothing beside it names the epic: it has the name itself, for the pointer and a screen reader. */
export function NamedEpicDot({ epic }: { epic?: EpicRef }) {
  if (!epic) return <EpicDot />;
  return (
    <BeadHover id={epic.id} named>
      <span role="img" aria-label={`Epic ${epic.id} ${epic.title}`} className="inline-flex"><EpicDot epic={epic} /></span>
    </BeadHover>
  );
}

/** The epic's colour down the left edge of a card. */
export function EpicEdge({ epic }: { epic: Coloured }) {
  return <span aria-hidden="true" data-epic-edge={epic.id} className={`absolute inset-y-0 left-0 w-1 ${KEEP}`} style={{ background: epicColour(epic) }} />;
}

/** shadcn's badge filled with the epic's colour. Contrast themes of Windows drop the fill and give it a border, as they do every badge. */
export function EpicPill({ epic, className, ...props }: { epic: Coloured; 'data-hover-text'?: string } & Omit<ComponentProps<typeof Badge>, 'variant' | 'style'>) {
  return <Badge {...props} variant="secondary" className={cn('text-epic-foreground', className)} style={{ background: epicColour(epic) }} />;
}
