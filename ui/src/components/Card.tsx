import type { DragEvent } from 'react';
import { cn } from 'cn';
import type { BeadCard } from '../../../src/cockpit/model.ts';
import { sessionLight } from '../lib/format.ts';
import { epicColour } from '../lib/lanes.ts';
import { beadHref } from '../lib/route.ts';
import { useCurrentRoute } from '../useRoute.ts';
import { ExtraPills, Pill, PriorityPill, StatusPill } from './Pill.tsx';
import { SessionLight } from './SessionLight.tsx';
import { Card as UiCard } from './ui/card.tsx';

type Drag = { onDragStart: (e: DragEvent<HTMLAnchorElement>) => void; onDragEnd: () => void };

/**
 * `terminal`: the cockpit has a live terminal for this bead. `card.live` is a different fact: the tracker records a session as live.
 * Both, and `card.needsYou`, show as one light (`sessionLight`); the tooltip says which.
 * `drag`: the board makes the card draggable. It stays a link, so keyboard and click work as before.
 */
export function Card({ card, selected, terminal = false, drag, dragging = false }: { card: BeadCard; selected: boolean; terminal?: boolean; drag?: Drag; dragging?: boolean }) {
  const route = useCurrentRoute();
  const light = sessionLight(card, terminal);
  const stripe = epicColour(card.parent);
  return (
    <a
      className={cn('mb-2 block rounded-lg text-inherit no-underline focus-visible:outline-2 focus-visible:outline-ring', drag && 'cursor-grab', dragging && 'opacity-50')}
      href={beadHref(route, card.id)}
      data-bead-id={card.id}
      aria-current={selected ? 'true' : undefined}
      draggable={drag ? true : undefined}
      onDragStart={drag?.onDragStart}
      onDragEnd={drag?.onDragEnd}
    >
      <UiCard
        size="sm"
        className={cn(
          'relative gap-1 px-2.5 py-2 transition-shadow hover:ring-foreground/25',
          stripe && 'pl-3.5',
          selected && 'ring-2 ring-primary hover:ring-primary',
        )}
      >
        {stripe && <span aria-hidden="true" data-epic-stripe={card.parent} className="absolute inset-y-0 left-0 w-1" style={{ background: stripe }} />}
        <div className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
          {card.id}
          {light && <SessionLight state={light.state} label={light.label} />}
          <span className="spacer" />
          <PriorityPill priority={card.priority} />
        </div>
        <div className="text-sm font-medium leading-snug">{card.title}</div>
        <div className="flex flex-wrap items-center gap-1">
          <Pill>{card.type}</Pill>
          <StatusPill card={card} />
          <ExtraPills card={card} />
          {card.parent && <Pill variant="secondary">⤴ {card.parent}</Pill>}
        </div>
      </UiCard>
    </a>
  );
}
