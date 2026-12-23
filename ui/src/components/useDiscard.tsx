import { useRef, type FocusEvent } from 'react';
import { DISCARD } from '../lib/question.ts';
import { ask } from './Ask.tsx';

/**
 * Leaving a form with unsaved text, the same everywhere: Cancel, the X and Esc call `leave`, which asks first when
 * `dirty`. Put `onFocus` on the form: Keep editing goes back to the field.
 */
export function useDiscard(dirty: boolean, onClose: () => void) {
  /** The field to go back to. */
  const field = useRef<HTMLElement>(null);
  return {
    leave: () => {
      if (!dirty) return onClose();
      void ask(DISCARD, () => field.current).then((yes) => yes && onClose());
    },
    onFocus: (e: FocusEvent) => {
      const t = e.target;
      if (t instanceof HTMLInputElement || t instanceof HTMLSelectElement || t instanceof HTMLTextAreaElement) field.current = t;
    },
  };
}
