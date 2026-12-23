import { useEffect, useState } from 'react';
import { DANGER, FORCED_EDGE } from '../lib/look.ts';
import type { Question } from '../lib/question.ts';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from './ui/alert-dialog.tsx';

type Asked = Question & {
  /** What has the focus after the answer. */
  back: () => HTMLElement | null | undefined;
  /** The first answer. The question can still be pressed while it fades out. */
  answer?: boolean;
  settle: (yes: boolean) => void;
};

let show: ((a: Asked) => void) | undefined;
/** The question on screen, until its answer has been told. */
let now: Asked | undefined;

/** A question of `ask` waits for its answer: a move to another address does nothing. */
export const asking = (): boolean => now !== undefined;

/** Any question is on screen, Delete's too: the menus' commands and keys do nothing. */
export const questionOpen = (): boolean => asking() || document.querySelector('[role="alertdialog"]') !== null;

/**
 * Ask before something is lost or ended. The answer comes once the question is gone and the focus is back where it was,
 * or on what `back` finds. Esc is No. One question at a time: what is asked while one is open counts as answered No.
 */
export function ask(q: Question, back?: Asked['back']): Promise<boolean> {
  const was = document.activeElement;
  return new Promise((settle) => {
    if (!show || now) return settle(false);
    show({ ...q, back: () => back?.() ?? (was instanceof HTMLElement ? was : undefined), settle });
  });
}

/** Where the questions of `ask` show. App has one. */
export function AskHost() {
  const [q, setQ] = useState<Asked>();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    show = (next) => {
      now = next;
      setQ(next);
      setOpen(true);
    };
    return () => {
      show = undefined;
      now?.settle(false);
      now = undefined;
    };
  }, []);
  return (
    <AlertDialog
      open={open}
      onOpenChange={(o) => {
        if (q && !o) q.answer ??= false;
        setOpen(o);
      }}
    >
      {q && (
        <AlertDialogContent
          data-ask=""
          className={FORCED_EDGE}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            const a = now;
            now = undefined;
            a?.back()?.focus({ preventScroll: true });
            a?.settle(a.answer === true);
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{q.title}</AlertDialogTitle>
            <AlertDialogDescription>{q.text}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{q.no ?? 'Cancel'}</AlertDialogCancel>
            <AlertDialogAction variant={q.destructive ? 'destructive' : 'default'} className={q.destructive ? DANGER : undefined} onClick={() => void (q.answer ??= true)}>{q.yes}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      )}
    </AlertDialog>
  );
}
