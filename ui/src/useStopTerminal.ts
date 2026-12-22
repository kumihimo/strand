import { useEffect, useState } from 'react';
import { stopTerminal } from './api.ts';
import { messageOf } from './lib/errors.ts';

/** After Stop the process can take several seconds to end: past this the button comes back. */
const STOP_SLOW_MS = 15_000;

/**
 * Stop for the live terminal `liveId`. It is over once that terminal shows as exited or leaves the list. If it takes
 * long, `note` says so and Stop can be pressed again. `onProblem` gets a failure's message, and undefined on a press.
 */
export function useStopTerminal(liveId: string | undefined, onChanged: () => void, onProblem: (m: string | undefined) => void) {
  const [stopping, setStopping] = useState<string>();
  const [slow, setSlow] = useState(false);
  const [presses, setPresses] = useState(0);
  const now = stopping !== undefined && stopping === liveId;
  useEffect(() => {
    if (stopping !== undefined && stopping !== liveId) {
      setStopping(undefined);
      setSlow(false);
      setPresses(0);
    }
  }, [stopping, liveId]);
  useEffect(() => {
    if (!now) return;
    const timer = setTimeout(() => setSlow(true), STOP_SLOW_MS);
    return () => clearTimeout(timer);
  }, [now, presses]);
  const stop = (tid: string) => {
    onProblem(undefined);
    setSlow(false);
    setStopping(tid);
    // A new press restarts the slow timer, even when `stopping` keeps its value.
    setPresses((n) => n + 1);
    stopTerminal(tid).then(onChanged, (e) => {
      setStopping(undefined);
      onProblem(messageOf(e));
    });
  };
  const note = !(now && slow) ? undefined : presses > 1 ? 'Still stopping. If it does not end, restart the cockpit.' : 'Still stopping. Press Stop again to end it.';
  return { stop, busy: now && !slow, note };
}
