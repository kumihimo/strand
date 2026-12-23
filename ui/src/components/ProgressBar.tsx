import { cn } from 'cn';
import { DONE_FILL, OPEN_PART, percentText } from '../lib/progress.ts';
import { Progress } from './ui/progress.tsx';

/**
 * A progress bar with its percent beside it, or `empty` and no bar. The bar carries the percent for a screen reader,
 * so the text is hidden from it. `name` says what the bar is of; `strips` are the states inside the open part, each
 * with its share of it. shadcn's bar shows one value and tells a screen reader none, so it gets its value here, and the
 * open part is drawn over its end.
 */
export function ProgressBar({ name, percent, empty, strips = [] }: { name: string; percent: number | undefined; empty?: string; strips?: { key: string; look: string; share: number }[] }) {
  if (percent === undefined) return <div className="mt-1 text-xs text-muted-foreground">{percentText(percent, empty)}</div>;
  return (
    <div className="mt-1 mb-0.5 flex items-center gap-2">
      {/* Windows' own contrast themes drop backgrounds, and a bar is nothing else. */}
      <div className="relative min-w-0 flex-1 forced-color-adjust-none">
        <Progress value={percent} aria-label={name} aria-valuenow={percent} aria-valuetext={percentText(percent)} className={cn('rounded-sm', DONE_FILL)} />
        {percent < 100 && (
          <i aria-hidden="true" data-part="open" className={cn('absolute inset-y-0 right-0 flex items-end gap-0.5 bg-muted', percent > 0 ? 'rounded-r-sm' : 'rounded-sm', OPEN_PART)} style={{ left: `min(${percent}%, 100% - 6px)` }}>
            {strips.map((s) => (
              <i key={s.key} className={cn('block min-w-0.5', s.look)} style={{ flex: `${s.share} 1 0` }} />
            ))}
          </i>
        )}
      </div>
      <span aria-hidden="true" className="min-w-[4ch] flex-none text-right text-xs font-medium tabular-nums">{percentText(percent)}</span>
    </div>
  );
}
