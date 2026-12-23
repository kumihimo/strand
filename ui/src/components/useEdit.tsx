import { useRef, useState, type ReactNode } from 'react';
import { getBead } from '../api.ts';
import { useOnChanged } from '../changes.ts';
import { changedText } from '../lib/detail.ts';
import { useApi } from '../useApi.ts';
import { usePoll } from '../usePoll.ts';
import { EditBead } from './EditBead.tsx';
import { Notice } from './Notice.tsx';
import { Button } from './ui/button.tsx';

const POLL_MS = 15_000;

type P = {
  onSaved: () => void;
  onDirty: (dirty: boolean) => void;
  onError: (e: unknown) => void;
  /** Where the focus goes when the Edit button has gone with its epic or milestone. */
  fallback: () => HTMLElement | null;
};

/**
 * Edit for an epic or a milestone on its own page: the Edit form of the drawer, on the bead as it is now. The page
 * puts `form` outside the part that shows one epic: the form keeps the one it was opened on, and its text, whatever the
 * page shows by then.
 */
export function useEdit({ onSaved, onDirty, onError, fallback }: P): { button: (id: string) => ReactNode; notice: (id: string) => ReactNode; form: ReactNode } {
  const [open, setOpen] = useState<string>();
  const [saved, setSaved] = useState<{ on: string; text: string; warn: boolean }>();
  const btn = useRef<HTMLButtonElement>(null);
  /** The one whose Edit button is on the page. */
  const shown = useRef<string>(undefined);
  return {
    button: (id) => (
      <Button ref={(el) => void ((btn.current = el), el && (shown.current = id))} type="button" variant="outline" aria-haspopup="dialog" onClick={() => (setSaved(undefined), setOpen(id))}>
        Edit
      </Button>
    ),
    notice: (id) => saved?.on === id && <Notice kind={saved.warn ? 'warning' : 'done'} className="order-last my-0 basis-full">{saved.text}</Notice>,
    form: open !== undefined && (
      <Form
        key={open}
        id={open}
        onDirty={onDirty}
        onError={onError}
        onFailed={() => setOpen(undefined)}
        onClose={(o) => {
          setOpen(undefined);
          const warn = [o?.warn, o?.notApproved && `Not approved: ${o.notApproved}`].filter(Boolean).join(' ');
          if (o?.saved) {
            setSaved({ on: open, text: [`Saved${o.changed.length ? `: ${changedText(o.changed)}` : ''}.`, warn].filter(Boolean).join(' '), warn: warn !== '' });
            onSaved();
          }
          requestAnimationFrame(() => ((shown.current === open && btn.current) || fallback())?.focus());
        }}
      />
    ),
  };
}

function Form({ id, onClose, onFailed, onDirty, onError }: { id: string; onFailed: () => void } & Pick<Parameters<typeof EditBead>[0], 'onClose' | 'onDirty'> & { onError: (e: unknown) => void }) {
  const { data, reload } = useApi(() => getBead(id), id, (e) => {
    // An open form stays, also when the bead is gone: Save says so, and its text can still be copied.
    if (data) return;
    onError(e);
    onFailed();
  });
  usePoll(reload, POLL_MS);
  useOnChanged(reload);
  return data ? <EditBead d={data} onClose={onClose} onDirty={onDirty} /> : null;
}
