import { useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { cn } from 'cn';
import { copyText } from '../lib/copy.ts';
import { Button } from './ui/button.tsx';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip.tsx';

/** How long "Copied" shows, at most: it goes with the focus and with Escape too. A failure stays until one of those or the next press. */
const COPIED_MS = 2_000;

/**
 * The id of the bead in the drawer: a press copies all of it. The result shows in its tooltip, so the id stays in view
 * and nothing in the bar moves. Give it the id as its `key`: the result is about that bead only.
 */
export function CopyId({ id, variant = 'ghost', side, className }: { id: string; variant?: 'ghost' | 'outline'; side?: ComponentProps<typeof TooltipContent>['side']; className?: string }) {
  const button = useRef<HTMLButtonElement>(null);
  const text = useRef<HTMLSpanElement>(null);
  const [hint, setHint] = useState(false);
  /** `n` makes the same words a new text for a screen reader, so a second copy is said too. */
  const [result, setResult] = useState<{ ok: boolean; n: number }>();
  useEffect(() => {
    if (!result?.ok) return;
    const t = setTimeout(() => setResult(undefined), COPIED_MS);
    return () => clearTimeout(t);
  }, [result]);

  // After the class that lets it be selected is on it.
  useLayoutEffect(() => {
    if (result?.ok === false && text.current) getSelection()?.selectAllChildren(text.current);
  }, [result]);

  const copy = async () => {
    const ok = await copyText(id);
    // A late failure takes the selection from nothing else.
    if (!ok && document.activeElement !== button.current) return;
    setResult((was) => ({ ok, n: (was?.n ?? 0) + 1 }));
  };
  const said = result && (result.ok ? 'Copied' : 'Could not copy. The id is selected: press Ctrl+C or ⌘C.');

  return (
    <>
      <Tooltip open={hint || result !== undefined} onOpenChange={setHint}>
        <TooltipTrigger asChild>
          <Button
            ref={button}
            type="button"
            variant={variant}
            size="xs"
            aria-label={`Copy ${id}`}
            className={cn('copyid min-w-0 shrink cursor-pointer px-1.5 font-mono font-normal focus-visible:ring-inset', className, result?.ok === false && 'select-all')}
            onClick={() => void copy()}
            // A press on the selected id that moves would drag the text, and be no click.
            onDragStart={(e) => e.preventDefault()}
            onBlur={() => setResult(undefined)}
          >
            <span ref={text} className="truncate">{id}</span>
          </Button>
        </TooltipTrigger>
        <TooltipContent side={side} collisionPadding={8} hideWhenDetached className="wrap-anywhere forced-colors:border" onEscapeKeyDown={() => setResult(undefined)}>{said ?? `Copy ${id}`}</TooltipContent>
      </Tooltip>
      <span className="sr-only" role="status">{said && <span key={result.n}>{said}</span>}</span>
    </>
  );
}
