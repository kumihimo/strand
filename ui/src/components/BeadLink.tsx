import type { ReactNode } from 'react';
import { cn } from 'cn';
import { beadHref } from '../lib/route.ts';
import { useCurrentRoute } from '../useRoute.ts';
import { Badge } from './ui/badge.tsx';

/**
 * A bead id as a small outlined link that opens it in the drawer. `parent` gives it the epic colour. `row`: the link
 * stands for the bead's own row on the page, so it is marked while the bead is open.
 */
export function BeadLink({ id, title, parent, row, children }: { id: string; title?: string; parent?: boolean; row?: boolean; children?: ReactNode }) {
  const route = useCurrentRoute();
  return (
    <Badge asChild variant={parent ? 'secondary' : 'outline'} className={cn('h-auto rounded-md font-mono text-xs hover:border-ring', !parent && 'bg-background')}>
      <a href={beadHref(route, id)} title={title} data-bead-id={row ? id : undefined} aria-current={row && route.beadId === id ? 'true' : undefined}>
        {children ?? id}
      </a>
    </Badge>
  );
}
