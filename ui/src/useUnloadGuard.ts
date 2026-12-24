import { useEffect } from 'react';

function ask(e: BeforeUnloadEvent): void {
  e.preventDefault();
  // Some browsers still need a value here to show the prompt.
  e.returnValue = '';
}

/** While `active`, leaving or reloading the page asks for confirmation. Removed again when `active` turns false. */
export function useUnloadGuard(active: boolean): void {
  useEffect(() => {
    if (!active) return;
    addEventListener('beforeunload', ask);
    return () => removeEventListener('beforeunload', ask);
  }, [active]);
}

let running = 0;
/** Not `ask` itself: the hook would take it away. */
const askWhile = (e: BeforeUnloadEvent) => ask(e);

/** The same until `work` has ended, whatever page shows by then: a save that waits its turn is lost with the page. */
export function guardWhile(work: Promise<unknown>): void {
  if (running++ === 0) addEventListener('beforeunload', askWhile);
  const end = () => void (--running === 0 && removeEventListener('beforeunload', askWhile));
  work.then(end, end);
}
