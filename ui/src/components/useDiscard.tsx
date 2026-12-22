import { useEffect, useRef, useState, type FocusEvent } from 'react';
import { Button } from './ui/button.tsx';

/**
 * Leaving a form with unsaved text, the same everywhere: Cancel and the X call `leave`, Esc calls `escape`, and either
 * asks first when `dirty`. Put `prompt` above the form's buttons and `onFocus` on the form.
 */
export function useDiscard(dirty: boolean, onClose: () => void) {
  const [asking, setAsking] = useState(false);
  const keepBtn = useRef<HTMLButtonElement>(null);
  /** The field to go back to. */
  const field = useRef<HTMLElement>(null);
  useEffect(() => {
    if (asking) keepBtn.current?.focus();
  }, [asking]);

  const keep = () => {
    setAsking(false);
    requestAnimationFrame(() => field.current?.focus());
  };
  const leave = () => {
    if (!dirty) onClose();
    else if (asking) keepBtn.current?.focus();
    else setAsking(true);
  };
  return {
    leave,
    /** Esc with the question open goes back to the form. */
    escape: () => (asking ? keep() : leave()),
    onFocus: (e: FocusEvent) => {
      const t = e.target;
      if (t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement) field.current = t;
    },
    prompt: asking && (
      <div className="my-2.5 rounded-lg border border-warning px-2.5 py-2" role="alert">
        <p className="mb-1">Discard your changes?</p>
        <div className="flex flex-wrap items-center gap-2 py-2">
          <Button ref={keepBtn} type="button" onClick={keep}>Keep editing</Button>
          <Button type="button" variant="outline" onClick={onClose}>Discard</Button>
        </div>
      </div>
    ),
  };
}
