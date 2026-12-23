import { useCallback, useState } from 'react';
import { DEFAULT_VIEW, parseStoredView, type SortKey, type ViewState } from './lib/filter.ts';
import { parseSort } from './lib/sort.ts';
import type { Sorting, TableDef } from './lib/tables.ts';

export type ViewStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/*
 * Every storage access can throw (private windows, blocked site data) or the object can be absent.
 * The view then runs on defaults and just forgets on reload. `storage` is injectable for tests.
 */

export function readStoredView(key: string, storage?: ViewStorage, sortKeys?: readonly SortKey[]): ViewState {
  try {
    return parseStoredView((storage ?? localStorage).getItem(key), undefined, sortKeys);
  } catch {
    return DEFAULT_VIEW;
  }
}

function write(key: string, value: ViewState | Sorting, storage?: ViewStorage): void {
  try {
    (storage ?? localStorage).setItem(key, JSON.stringify(value));
  } catch {
    // Not remembered, still applied.
  }
}

export function writeStoredView(key: string, view: ViewState, storage?: ViewStorage): void {
  write(key, view, storage);
}

export function removeStoredView(key: string, storage?: ViewStorage): void {
  try {
    (storage ?? localStorage).removeItem(key);
  } catch {
    // Nothing to remove.
  }
}

/** A view's sort and filters, kept in `localStorage` under `key`. `sortKeys`: what it can sort by, else the Board's keys. */
export function useStoredView(key: string, sortKeys?: readonly SortKey[]): [ViewState, (next: ViewState) => void, () => void] {
  const [view, setView] = useState<ViewState>(() => readStoredView(key, undefined, sortKeys));
  const set = useCallback(
    (next: ViewState) => {
      setView(next);
      writeStoredView(key, next);
    },
    [key],
  );
  const clear = useCallback(() => {
    setView(DEFAULT_VIEW);
    removeStoredView(key);
  }, [key]);
  return [view, set, clear];
}

export function readStoredSort<T>(table: TableDef<T>, storage?: ViewStorage): Sorting {
  try {
    return parseSort((storage ?? localStorage).getItem(table.key), table.columns.filter((c) => !c.control).map((c) => c.key), table.sort);
  } catch {
    return table.sort;
  }
}

export function writeStoredSort<T>(table: TableDef<T>, sort: Sorting, storage?: ViewStorage): void {
  write(table.key, sort, storage);
}

/** A table's sort, kept in `localStorage` under the table's key. */
export function useStoredSort<T>(table: TableDef<T>): [Sorting, (next: Sorting) => void] {
  const [sort, setSort] = useState<Sorting>(() => readStoredSort(table));
  const set = useCallback(
    (next: Sorting) => {
      setSort(next);
      writeStoredSort(table, next);
    },
    [table],
  );
  return [sort, set];
}

/** One of a few, kept in `localStorage` under `key`. The first is the default, also for a stored value that is none of them. */
export function useStoredChoice<T extends string>(key: string, options: readonly [T, ...T[]]): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => readStoredChoice(key, options));
  const set = useCallback(
    (next: T) => {
      setValue(next);
      try {
        localStorage.setItem(key, next);
      } catch {
        // Not remembered, still applied.
      }
    },
    [key],
  );
  return [value, set];
}

export function readStoredChoice<T extends string>(key: string, options: readonly [T, ...T[]], storage?: ViewStorage): T {
  try {
    const raw = (storage ?? localStorage).getItem(key);
    return options.find((o) => o === raw) ?? options[0];
  } catch {
    return options[0];
  }
}
