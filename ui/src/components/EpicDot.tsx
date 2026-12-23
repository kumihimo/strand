import { epicColour } from '../lib/lanes.ts';

/** The epic colour as a small dot, with the epic id for a screen reader. */
export function EpicDot({ epic }: { epic?: string }) {
  if (!epic) return <span className="inline-block size-2.5" aria-hidden="true" />;
  return <span className="inline-block size-2.5 shrink-0 rounded-full" style={{ background: epicColour(epic) }} title={`Epic ${epic}`} />;
}
