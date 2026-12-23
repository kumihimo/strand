import { useEffect, useRef, useState } from 'react';
import type { BeadDiff, DiffKind } from '../../src/core/diff.ts';
import { getDiff } from './api.ts';
import { afterAll, toggled } from './lib/diff.ts';
import { messageOf } from './lib/errors.ts';

type Answer = { id: string; which: DiffKind } & ({ diff: BeadDiff } | { error: string });
type Seen = {
  id: string;
  which: DiffKind;
  /** The files whose code is open, by path. Kept over a refresh. */
  open: Record<DiffKind, ReadonlySet<string>>;
  /** The folders of the tree that are folded. */
  folded: ReadonlySet<string>;
  /** The file last pressed in the tree. */
  current?: string;
};
const NONE: ReadonlySet<string> = new Set();
const unseen = (id: string): Seen => ({ id, which: 'branch', open: { branch: NONE, uncommitted: NONE }, folded: NONE });

/**
 * The changes of a bead, for both the Files tab and the Diff tab: one answer and one choice, so the two never show
 * different ones. It is read when either comes on screen (`shown`) and on `read`. An answer for another bead or choice
 * is dropped, and the last one stays while a new one is read.
 */
export function useDiff(id: string, shown: boolean) {
  const [state, setState] = useState(() => unseen(id));
  // Another bead starts afresh.
  const seen = state.id === id ? state : unseen(id);
  const change = (part: Partial<Seen>) => setState({ ...seen, ...part });
  const { which } = seen;
  const [reads, setReads] = useState(0);
  const [busy, setBusy] = useState(true);
  const [answer, setAnswer] = useState<Answer>();
  useEffect(() => {
    if (!shown) return;
    let live = true;
    setBusy(true);
    getDiff(id, which)
      .then(
        (diff) => live && setAnswer({ id, which, diff }),
        (e) => live && setAnswer({ id, which, error: messageOf(e) }),
      )
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [id, which, reads, shown]);
  /** The file the Diff tab has still to go to. */
  const wanted = useRef<string>(undefined);
  const open = seen.open[which];
  const setOpen = (next: ReadonlySet<string>) => change({ open: { ...seen.open, [which]: next } });
  const cur = answer?.id === id && answer.which === which ? answer : undefined;
  return {
    which,
    choose: (next: DiffKind) => change({ which: next, current: undefined }),
    answer: cur,
    busy,
    read: () => setReads((n) => n + 1),
    open,
    toggle: (path: string) => setOpen(toggled(open, path)),
    toggleAll: () => cur && 'diff' in cur && cur.diff.state === 'diff' && setOpen(afterAll(cur.diff.files, open)),
    folded: seen.folded,
    fold: (key: string) => change({ folded: toggled(seen.folded, key) }),
    current: seen.current,
    /** Open a file in the Diff tab and go to it, in the changes on screen or in those of `kind`. */
    show: (path: string, kind: DiffKind = which) => {
      wanted.current = path;
      change({ which: kind, current: path, open: { ...seen.open, [kind]: new Set(seen.open[kind]).add(path) } });
    },
    /** The file to go to, once. */
    takeWanted: () => {
      const path = wanted.current;
      wanted.current = undefined;
      return path;
    },
  };
}
export type DiffState = ReturnType<typeof useDiff>;
