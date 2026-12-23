import { useRef, useState } from 'react';
import { cn } from 'cn';
import { ChevronDownIcon } from 'lucide-react';
import { closeVerdict, deleteVerdict, reopenVerdict, type ActionFacts } from '../../../src/core/bead-rules.ts';
import { containerQuestion, type ContainerAction, type ContainerPlan } from '../../../src/core/container-rules.ts';
import { AskFirstError, endContainer, reopenBead } from '../api.ts';
import { messageOf } from '../lib/errors.ts';
import { keepFocus } from '../keepFocus.ts';
import { DANGER, FORCED_EDGE, SCROLL_LIST } from '../lib/look.ts';
import { MenuItem } from './MenuItem.tsx';
import { Notice } from './Notice.tsx';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from './ui/alert-dialog.tsx';
import { Button } from './ui/button.tsx';
import { DropdownMenu, DropdownMenuContent, DropdownMenuSeparator, DropdownMenuTrigger } from './ui/dropdown-menu.tsx';
import { ScrollArea } from './ui/scroll-area.tsx';

type P = {
  id: string;
  /** What the page knows. The server has the last word. */
  facts: ActionFacts;
  /** In the bar of the drawer, where buttons are small. */
  bar?: boolean;
  onChanged: () => void;
  /** It is gone, and this menu with it, so the warning is for the caller to show. */
  onDeleted: (warning?: string) => void;
  /** What has the focus after a delete. */
  afterDelete?: () => HTMLElement | null;
};

/**
 * The Actions menu of an epic or a milestone, on its own page and in its drawer: Close or Reopen, and Delete. The
 * server says what there is to ask before a close or a delete, and asks again when that changed before the answer.
 */
export function ContainerActions({ id, facts, bar, onChanged, onDeleted, afterDelete }: P) {
  const [asked, setAsked] = useState<{ plan: ContainerPlan; again: boolean }>();
  const [problem, setProblem] = useState<string>();
  const [note, setNote] = useState<string>();
  const [busy, setBusy] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  /** `pressed`: the button of the question, which goes with it. Else the menu's own button, which is off while this runs. */
  const run = (what: Promise<unknown>, pressed: HTMLElement | null = trigger.current) => {
    if (pressed) keepFocus(pressed, () => (trigger.current ? (trigger.current.matches(':disabled') ? undefined : trigger.current) : afterDelete?.()));
    setBusy(true);
    setProblem(undefined);
    setNote(undefined);
    what.catch((e) => setProblem(messageOf(e))).finally(() => setBusy(false));
  };
  const end = (action: ContainerAction, token?: string, pressed?: HTMLElement) =>
    run(
      endContainer(action, id, token).then(
        (r) => {
          setAsked(undefined);
          if (action === 'delete') return onDeleted(r.warning);
          setNote(r.warning);
          onChanged();
        },
        (e) => {
          if (!(e instanceof AskFirstError)) throw e;
          setAsked({ plan: e.plan, again: token !== undefined });
        },
      ),
      pressed,
    );

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {bar ? (
            <Button ref={trigger} type="button" variant="outline" size="xs" disabled={busy}>
              Actions <ChevronDownIcon aria-hidden />
            </Button>
          ) : (
            <Button ref={trigger} type="button" variant="outline" disabled={busy}>
              Actions <ChevronDownIcon aria-hidden />
            </Button>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="min-w-56">
          {facts.status === 'closed' ? (
            <MenuItem label="Reopen" verdict={reopenVerdict(facts)} onSelect={() => run(reopenBead(id).then(onChanged))} />
          ) : (
            <MenuItem label="Close" verdict={closeVerdict(facts)} onSelect={() => end('close')} />
          )}
          <DropdownMenuSeparator />
          <MenuItem label="Delete" verdict={deleteVerdict(facts)} destructive onSelect={() => end('delete')} />
        </DropdownMenuContent>
      </DropdownMenu>
      {problem && !asked && <Notice kind="error" className="my-0">{problem}</Notice>}
      {note && <Notice kind="warning" className="my-0">{note}</Notice>}
      {asked && (
        <EndDialog
          // Another question starts again, with the focus on Cancel.
          key={asked.plan.token}
          plan={asked.plan}
          again={asked.again}
          busy={busy}
          problem={problem}
          onNo={() => {
            setAsked(undefined);
            setProblem(undefined);
          }}
          onYes={(pressed) => end(asked.plan.action, asked.plan.token, pressed)}
          onFocusBack={(e) => {
            e.preventDefault();
            trigger.current?.focus();
          }}
        />
      )}
    </>
  );
}

function EndDialog({ plan, again, busy, problem, onNo, onYes, onFocusBack }: { plan: ContainerPlan; again: boolean; busy: boolean; problem?: string; onNo: () => void; onYes: (pressed: HTMLElement) => void; onFocusBack: (e: Event) => void }) {
  const q = containerQuestion(plan, again);
  return (
    <AlertDialog open onOpenChange={(o) => !o && !busy && onNo()}>
      <AlertDialogContent className={FORCED_EDGE} onCloseAutoFocus={onFocusBack}>
        <AlertDialogHeader>
          <AlertDialogTitle className="[overflow-wrap:anywhere]">{q.title}</AlertDialogTitle>
          <AlertDialogDescription>{q.text}</AlertDialogDescription>
        </AlertDialogHeader>
        {q.beads.length > 0 && (
          <ScrollArea type="auto" className={cn(SCROLL_LIST, 'max-h-[40vh] rounded-lg border bg-muted text-xs [overflow-wrap:anywhere]')}>
            <ul className="px-2.5 py-2" aria-label="Beads in it">
              {q.beads.map((b) => <li key={b}>{b}</li>)}
            </ul>
          </ScrollArea>
        )}
        {problem && <Notice kind="error" className="my-0">{problem}</Notice>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
          {/* It stays until the answer, so a refusal or a new list shows here. */}
          <AlertDialogAction variant={q.destructive ? 'destructive' : 'default'} className={q.destructive ? DANGER : undefined} onClick={(e) => (e.preventDefault(), onYes(e.currentTarget))} disabled={busy}>
            {busy ? (plan.action === 'close' ? 'Closing…' : 'Deleting…') : q.yes}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
