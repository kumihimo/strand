import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { cn } from 'cn';
import { EDGES, dragSize, fit, keySize, limits, type Edge } from '../lib/size.ts';
import { useSize } from '../useSize.ts';

type P = {
  edge: Edge;
  /** In a sheet: its first child. Else the edge sits between the page and the pane it sizes. */
  sheet?: boolean;
  /** The pane has its most, by its Expand button. */
  expanded?: boolean;
  /** Dragged to the most, or away from it. */
  onExpanded?: (expanded: boolean) => void;
};

type Drag = { pointer: number; at: number; from: number; moved: boolean; size: number; off: () => void };

/**
 * The edge of a pane, to drag or to move with the arrow keys; a double click gives the normal size back. It sets
 * `--pane-size` on the pane by itself, so a drag draws nothing else again. The pointer leaves the focus where it was,
 * so a drag does not take it out of a terminal.
 */
export function PaneEdge({ edge, sheet, expanded = false, onExpanded }: P) {
  const { axis, name } = EDGES[edge];
  const el = useRef<HTMLDivElement>(null);
  const [chosen, setChosen] = useSize(edge);
  const [room, setRoom] = useState(0);
  /** The size while it is dragged. */
  const [live, setLive] = useState<number>();
  const drag = useRef<Drag>(undefined);
  /** Whether each of the last two presses moved the edge. */
  const presses = useRef<[boolean, boolean]>([false, false]);

  const { least, most } = limits(edge, room);
  const size = live ?? (expanded ? most : fit(edge, chosen, room));
  const fixed = most <= least;

  useLayoutEffect(() => {
    const box = sheet ? document.documentElement : el.current!.parentElement!;
    const measure = () => {
      const lane = sheet ? 0 : axis === 'y' ? el.current!.offsetHeight : el.current!.offsetWidth;
      setRoom((axis === 'y' ? box.clientHeight : box.clientWidth) - lane);
    };
    measure();
    const seen = new ResizeObserver(measure);
    seen.observe(box);
    return () => seen.disconnect();
  }, [axis, sheet]);

  const paneOf = () => (sheet ? el.current!.closest<HTMLElement>('[role="dialog"]') : (el.current!.nextElementSibling as HTMLElement | null));
  // After every render: the pane can be a new element.
  useLayoutEffect(() => paneOf()?.style.setProperty('--pane-size', `${size}px`));
  // An edge that goes gives the focus to its pane.
  useLayoutEffect(() => {
    if (fixed && document.activeElement === el.current) paneOf()?.focus({ preventScroll: true });
  }, [fixed]);

  const choose = (next: number) => {
    // The most is what Expand gives. The size chosen before stays, for Shrink.
    if (onExpanded && next >= most) return onExpanded(true);
    setChosen(next);
    onExpanded?.(false);
  };

  const end = (keep: boolean) => {
    const d = drag.current;
    if (!d) return;
    drag.current = undefined;
    d.off();
    setLive(undefined);
    // Held at a limit it changes nothing, and in a small window that is not what was chosen.
    if (keep && d.size !== d.from) choose(d.size);
  };
  // Gone, or turned: the drag is over.
  useEffect(() => () => end(false), [edge]);

  const where = (e: PointerEvent) => (axis === 'y' ? e.clientY : e.clientX);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !e.isPrimary || drag.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    // Before a terminal or the sheet sees it.
    const onKey = (k: globalThis.KeyboardEvent) => {
      if (k.key !== 'Escape') return;
      k.preventDefault();
      k.stopImmediatePropagation();
      end(false);
    };
    addEventListener('keydown', onKey, true);
    presses.current = [presses.current[1], false];
    drag.current = { pointer: e.pointerId, at: where(e), from: size, moved: false, size, off: () => removeEventListener('keydown', onKey, true) };
  };
  const onPointerMove = (e: PointerEvent) => {
    const d = drag.current;
    if (d?.pointer !== e.pointerId) return;
    const delta = where(e) - d.at;
    // A double click can shake a little.
    if (!d.moved && Math.abs(delta) < 3) return;
    d.moved = true;
    presses.current[1] = true;
    d.size = dragSize(edge, d.from, delta, room);
    setLive(d.size);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || drag.current) return;
    const next = keySize(edge, e.key, size, room);
    if (next === undefined) return;
    e.preventDefault();
    e.stopPropagation();
    if (next !== size) choose(next);
  };

  return (
    <div
      ref={el}
      role="separator"
      tabIndex={0}
      aria-orientation={axis === 'y' ? 'horizontal' : 'vertical'}
      aria-label={name}
      aria-valuenow={size}
      aria-valuemin={least}
      aria-valuemax={most}
      aria-valuetext={`${size} pixels`}
      data-edge={edge}
      data-dragging={live === undefined ? undefined : ''}
      className={cn('paneedge touch-none hover:bg-accent focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring data-dragging:bg-accent', axis === 'y' ? 'edge-y cursor-ns-resize' : 'edge-x cursor-ew-resize', fixed && 'invisible')}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => drag.current?.pointer === e.pointerId && end(true)}
      // Taken away by the system: as it was.
      onPointerCancel={() => end(false)}
      onLostPointerCapture={() => end(false)}
      // No text selection, and the focus stays where it is.
      onMouseDown={(e) => e.preventDefault()}
      onDoubleClick={() => {
        // A press and then a drag is a double click for the browser.
        if (presses.current.includes(true)) return;
        setChosen(undefined);
        onExpanded?.(false);
      }}
      onKeyDown={onKeyDown}
    >
      <span aria-hidden="true" className="grip rounded-full bg-muted-foreground forced-colors:bg-[CanvasText]" />
    </div>
  );
}
