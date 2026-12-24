import type { DragEvent } from 'react';
import { cn } from 'cn';
import type { BeadCard } from '../../../src/cockpit/model.ts';
import { sessionLight } from '../lib/format.ts';
import { FORCED_EDGE } from '../lib/look.ts';
import { beadHref } from '../lib/route.ts';
import { useCurrentRoute } from '../useRoute.ts';
import { BeadHover } from './BeadHover.tsx';
import { EpicEdge, EpicPill } from './EpicDot.tsx';
import { ExtraPills, Pill, PriorityPill, StatusPill } from './Pill.tsx';
import { SessionLight } from './SessionLight.tsx';
import { Card as UiCard } from './ui/card.tsx';
import { typeName } from '../../../src/core/names.ts';

type Drag = { onDragStart: (e: DragEvent<HTMLAnchorElement>) => void; onDragEnd: () => void };

/**
 * The edge and one pill have the colour of the epic the bead is right under, and the pill names it.
 * `terminal`: the cockpit has a live terminal for this bead. `card.live` is a different fact: the tracker records a session as live.
 * Both, and `card.needsYou`, show as one light (`sessionLight`); the tooltip says which.
 * Under the pointer it says the start of its story and its epic (`BeadHover`), and on the pill the epic's id and title.
 * `drag`: the board makes the card draggable. It stays a link, so keyboard and click work as before.
 */
export function Card({ card, selected, terminal = false, drag, dragging = false }: { card: BeadCard; selected: boolean; terminal?: boolean; drag?: Drag; dragging?: boolean }) {
  const route = useCurrentRoute();
  const light = sessionLight(card, terminal);
  const { epic } = card;
  return (
    <BeadHover id={card.id}>
      <a
        className={cn('mb-2 block rounded-lg text-inherit no-underline outline-offset-2 focus-visible:outline-2 focus-visible:outline-foreground', drag && 'cursor-grab', dragging && 'opacity-50')}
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
            FORCED_EDGE,
            epic && 'pl-3.5',
            selected && 'ring-2 ring-primary hover:ring-primary forced-colors:border-3 forced-colors:border-[Highlight]',
          )}
        >
          {epic && <EpicEdge epic={epic} />}
          <div className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
            {card.id}
            {light && <SessionLight state={light.state} label={light.label} />}
            <span className="spacer" />
            <PriorityPill priority={card.priority} />
          </div>
          <div className="text-sm font-medium leading-snug">{card.title}</div>
          <div className="flex flex-wrap items-center gap-1">
            <Pill>{typeName(card.type)}</Pill>
            <StatusPill card={card} />
            <ExtraPills card={card} />
            {epic ? (
              <EpicPill epic={epic} className="max-w-full shrink" data-hover-text={`Epic ${epic.id} ${epic.title}`}><span className="truncate">⤴ {epic.title}</span></EpicPill>
            ) : (
              card.parent && <Pill variant="secondary">⤴ {card.parent}</Pill>
            )}
          </div>
        </UiCard>
      </a>
    </BeadHover>
  );
}
