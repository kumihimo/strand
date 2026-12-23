import { useRef } from 'react';
import { selectedEpic } from './lib/views.ts';

/**
 * The epic or milestone a page shows when its address names none: the first in the list, and then that one for as long
 * as it is there. The list is sorted again at each poll, and another one may come first.
 */
export function useStay(): { id: () => string | undefined; pick: <T extends { id: string }>(list: readonly T[], selected: string | undefined) => T | undefined } {
  const stay = useRef<string>(undefined);
  return {
    id: () => stay.current,
    pick: (list, selected) => {
      const now = selectedEpic(list, selected, stay.current);
      // One the address names is a choice, not the default: going back to the plain address shows the default again.
      if (now && now.id !== selected) stay.current = now.id;
      return now;
    },
  };
}
