import type { ReactNode } from 'react';
import { cn } from 'cn';
import { Alert, AlertAction, AlertDescription } from './ui/alert.tsx';
import { Empty, EmptyDescription } from './ui/empty.tsx';
import { Spinner } from './ui/spinner.tsx';

const LOOK = { error: 'text-destructive', warning: 'text-warning', done: 'text-success', note: '' } as const;

/**
 * What a press led to, or what is wrong, on its own line where it belongs. It stays until it is no longer true. An
 * error interrupts a screen reader; the rest waits its turn. `action` is a button at its right end.
 */
export function Notice({ kind = 'note', className, action, children }: { kind?: keyof typeof LOOK; className?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <Alert variant={kind === 'error' ? 'destructive' : 'default'} role={kind === 'error' ? 'alert' : 'status'} className={cn('my-2', className)}>
      <AlertDescription className={cn('[overflow-wrap:anywhere]', LOOK[kind])}>{children}</AlertDescription>
      {action && <AlertAction>{action}</AlertAction>}
    </Alert>
  );
}

/** An empty list, in one line where the list would be. `page`: the whole page or pane is empty. */
export function Nothing({ page, className, role, children }: { page?: boolean; className?: string; role?: 'status'; children: ReactNode }) {
  return (
    <Empty role={role} className={cn(page ? 'flex-none border' : 'flex-none items-start p-0 text-left', className)}>
      <EmptyDescription className={cn(!page && 'text-xs')}>{children}</EmptyDescription>
    </Empty>
  );
}

/** Something is being read. The words say what, so the spinner is hidden from a screen reader. */
export function Loading({ className, children = 'Loading…' }: { className?: string; children?: ReactNode }) {
  return (
    <p className={cn('flex items-center gap-1.5 text-xs text-muted-foreground', className)} role="status">
      <Spinner role={undefined} aria-label={undefined} aria-hidden="true" className="size-3.5 flex-none motion-reduce:animate-none" />
      {children}
    </p>
  );
}
