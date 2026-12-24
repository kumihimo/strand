import { useCallback, useEffect, useRef, useState } from 'react';

/** Load once per `key` change; errors go to `onError` (the app's banner). `reload` ends once what it read is shown, or failed. */
export function useApi<T>(load: () => Promise<T>, key: string, onError: (e: unknown) => void) {
  const [data, setData] = useState<T>();
  const [tick, setTick] = useState(0);
  const waiting = useRef<(() => void)[]>([]);
  useEffect(() => {
    let live = true;
    load()
      .then((d) => live && setData(d), (e) => live && onError(e))
      // Who waited for a read that another one replaced waits for that one.
      .finally(() => live && waiting.current.splice(0).forEach((done) => done()));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, tick]);
  const reload = useCallback(
    () =>
      new Promise<void>((done) => {
        waiting.current.push(done);
        setTick((t) => t + 1);
      }),
    [],
  );
  return { data, reload };
}
