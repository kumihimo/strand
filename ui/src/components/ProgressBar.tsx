import { cn } from 'cn';
import { DONE_PART, OPEN_PART, percentText } from '../lib/progress.ts';

/**
 * A progress bar with its percent beside it, or `empty` and no bar. The bar carries the percent for a screen reader,
 * so the text is hidden from it. `name` says what the bar is of; `strips` are the states inside the open part, each
 * with its share of it.
 */
export function ProgressBar({ name, percent, empty, strips = [] }: { name: string; percent: number | undefined; empty?: string; strips?: { key: string; look: string; share: number }[] }) {
  if (percent === undefined) return <div className="mt-1 text-xs text-muted-foreground">{percentText(percent, empty)}</div>;
  return (
    <div className="mt-1 mb-0.5 flex items-center gap-2">
      {/* Windows' own contrast themes drop backgrounds, and a bar is nothing else. */}
      <div className="flex min-w-0 flex-1 forced-color-adjust-none overflow-hidden rounded-sm bg-muted" role="progressbar" aria-label={name} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-valuetext={percentText(percent)}>
        {percent > 0 && <i className={cn('block', DONE_PART)} style={{ flex: `${percent} 1 0` }} />}
        {percent < 100 && (
          <i className={cn('flex min-w-1.5 items-end gap-0.5', OPEN_PART)} style={{ flex: `${100 - percent} 1 0` }}>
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
