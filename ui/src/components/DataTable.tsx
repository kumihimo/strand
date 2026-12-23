import type { ReactNode } from 'react';
import { ArrowDownIcon, ArrowUpIcon } from 'lucide-react';
import { cn } from 'cn';
import { nextSort } from '../lib/sort.ts';
import type { Sorting, TableDef } from '../lib/tables.ts';
import { Button } from './ui/button.tsx';
import { Table, TableBody, TableCaption, TableHead, TableHeader, TableRow } from './ui/table.tsx';

/**
 * A heading that sorts by its column on a press, and reverses on the next. The arrow sits in the gap between columns, so it takes no width and nothing moves.
 * In a narrow table a heading of two words may take two lines.
 */
function SortHead({ label, dir, onPress }: { label: string; dir?: Sorting['dir']; onPress: () => void }) {
  const Arrow = dir === 'desc' ? ArrowDownIcon : ArrowUpIcon;
  return (
    <TableHead scope="col" aria-sort={dir && (dir === 'asc' ? 'ascending' : 'descending')}>
      <Button type="button" variant="ghost" size="xs" className="relative -mx-1.5 px-1.5 text-left focus-visible:ring-inset @max-[900px]:-mx-1 @max-[900px]:h-auto @max-[900px]:min-h-6 @max-[900px]:px-1 @max-[900px]:whitespace-normal" onClick={onPress}>
        {label}
        <Arrow aria-hidden="true" className={cn('absolute -right-1 size-2.5 transition-none @max-[900px]:-right-1.5', !dir && 'opacity-0 group-hover/button:opacity-50 group-focus-visible/button:opacity-50')} />
      </Button>
    </TableHead>
  );
}

/**
 * Every table of the cockpit. The headings come from the table's definition (lib/tables.ts), where a column with
 * data must say how it sorts. `children` are the body's rows, already in order (sortTable), each keyed by its id.
 * What saves room follows the width of the table's own place, not the window's: with a list beside it the table has
 * less room in a window of 1000 px than in one of 800. Under 900 px it gives up padding and wraps more.
 */
export function DataTable<T>({ table, sort, onSort, className, caption, children }: { table: TableDef<T>; sort: Sorting; onSort: (next: Sorting) => void; className?: string; caption?: string; children: ReactNode }) {
  return (
    <div className="@container">
      <div className="@max-[900px]:-mx-1">
        <Table className={cn('text-xs @max-[900px]:[&_td]:px-1 @max-[900px]:[&_th]:px-1 @max-[900px]:[&_td_[data-slot=badge]]:px-1.5 [&_th:last-child]:pr-2.5', className)}>
          {caption && <TableCaption className="sr-only">{caption}</TableCaption>}
          <TableHeader>
            <TableRow>
              {table.columns.map((c) =>
                c.control ? (
                  <TableHead key={c.key} scope="col"><span className="sr-only">{c.label}</span></TableHead>
                ) : (
                  <SortHead key={c.key} label={c.label} dir={sort.by === c.key ? sort.dir : undefined} onPress={() => onSort(nextSort(sort, c.key))} />
                ),
              )}
            </TableRow>
          </TableHeader>
          <TableBody>{children}</TableBody>
        </Table>
      </div>
    </div>
  );
}
