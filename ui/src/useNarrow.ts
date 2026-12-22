import { useSyncExternalStore } from 'react';

/** The width at which layout.css puts the panes under each other. */
const QUERY = '(max-width: 900px)';

function subscribe(changed: () => void): () => void {
  const m = matchMedia(QUERY);
  m.addEventListener('change', changed);
  return () => m.removeEventListener('change', changed);
}

export const useNarrow = (): boolean => useSyncExternalStore(subscribe, () => matchMedia(QUERY).matches);
