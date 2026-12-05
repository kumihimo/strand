import { useEffect, useState } from 'react';
import { getHost } from './api.ts';

/**
 * While `starting` (a session start is in flight), whether the server is making the per-version copy the session
 * host runs from: the first start after an update copies the app, which takes a few seconds or more.
 */
export function usePreparing(starting: boolean): boolean {
  const [preparing, setPreparing] = useState(false);
  useEffect(() => {
    if (!starting) {
      setPreparing(false);
      return;
    }
    let live = true;
    const look = () =>
      getHost().then(
        (h) => live && setPreparing(!h.running && h.preparing === true),
        () => undefined,
      );
    const timer = setInterval(look, 1000);
    void look();
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [starting]);
  return preparing;
}
