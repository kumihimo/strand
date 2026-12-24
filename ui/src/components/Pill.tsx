import type { ComponentProps, ReactNode } from 'react';
import type { BeadCard } from '../../../src/cockpit/model.ts';
import { extraPills, statusPill, type StatusPillText } from '../lib/format.ts';
import { Badge } from './ui/badge.tsx';

type Variant = NonNullable<ComponentProps<typeof Badge>['variant']>;

/** A small label. The default is a muted outline; `variant` picks a theme colour. */
export function Pill({ variant = 'muted', className, title, children }: { variant?: Variant; className?: string; title?: string; children: ReactNode }) {
  return (
    <Badge variant={variant} className={className} title={title}>
      {children}
    </Badge>
  );
}

const PRIORITY: Record<number, Variant> = { 0: 'destructive-solid', 1: 'destructive', 2: 'warning' };

export function PriorityPill({ priority }: { priority: number }) {
  return <Pill variant={PRIORITY[priority] ?? 'muted'}>P{priority}</Pill>;
}

const STATUS: Record<StatusPillText, Variant> = {
  Closed: 'muted',
  'On hold': 'warning',
  Blocked: 'destructive',
  'Awaiting approval': 'warning',
  Ready: 'success',
  'In progress': 'info',
};

export function StatusPill({ card }: { card: BeadCard }) {
  const s = statusPill(card);
  return <Pill variant={STATUS[s]}>{s}</Pill>;
}

/** Extra pills name their colour by the old class; this maps it to a Badge variant. */
const EXTRA: Record<string, Variant> = { 'st-ci-unknown': 'warning', 'st-ci-failed': 'destructive', 'st-comments': 'info', 'st-reviewing': 'info' };

/** Pills beyond the status one, such as "CI unknown". */
export function ExtraPills({ card }: { card: BeadCard }) {
  return (
    <>
      {extraPills(card).map((p) => (
        <Pill key={p.label} variant={EXTRA[p.className] ?? 'muted'} title={p.title}>
          {p.label}
        </Pill>
      ))}
    </>
  );
}
