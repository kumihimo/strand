import { useCallback, useState } from 'react';
import { EDGES, parseSize, type Edge } from './lib/size.ts';

type Store = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

/* Every storage access can throw or the object can be absent: the sizes then last until the page is loaded again. */
const unstored = new Map<string, number>();

export function readSize(edge: Edge, storage?: Store): number | undefined {
  const { key } = EDGES[edge];
  try {
    return parseSize((storage ?? localStorage).getItem(key));
  } catch {
    return unstored.get(key);
  }
}

export function writeSize(edge: Edge, size: number | undefined, storage?: Store): void {
  const { key } = EDGES[edge];
  try {
    const s = storage ?? localStorage;
    if (size === undefined) s.removeItem(key);
    else s.setItem(key, String(size));
  } catch {
    if (size === undefined) unstored.delete(key);
    else unstored.set(key, size);
  }
}

/** The size chosen for a pane, kept per viewer. Undefined: the normal size. */
export function useSize(edge: Edge): [number | undefined, (size: number | undefined) => void] {
  const [size, setSize] = useState(() => readSize(edge));
  // The edge turned (the chat at 900 px): the size of the new one.
  const [of, setOf] = useState(edge);
  if (of !== edge) {
    setOf(edge);
    setSize(readSize(edge));
  }
  const set = useCallback(
    (next: number | undefined) => {
      setSize(next);
      writeSize(edge, next);
    },
    [edge],
  );
  return [size, set];
}
