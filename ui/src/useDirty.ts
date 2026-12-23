import { useLayoutEffect, useRef } from 'react';

/** Tell `tell` whether a form holds unsaved text, and that it does not once the form is gone. */
export function useDirty(dirty: boolean, tell: ((dirty: boolean) => void) | undefined): void {
  const ref = useRef(tell);
  ref.current = tell;
  // Layout effects: the guard knows before the next key or press.
  useLayoutEffect(() => ref.current?.(dirty), [dirty]);
  useLayoutEffect(() => () => ref.current?.(false), []);
}
