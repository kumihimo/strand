import { Component, Suspense, lazy, useCallback, useMemo, useRef, useState, type ReactNode } from 'react';
import type { EpicTree as Tree } from '../../../src/cockpit/epic-tree.ts';
import { getEpicTree } from '../api.ts';
import { useOnChanged } from '../changes.ts';
import { ApiError } from '../lib/errors.ts';
import { isFiltering, matches, type ViewState } from '../lib/filter.ts';
import { layoutTree, treeNotes, visibleTree } from '../lib/tree.ts';
import { useApi } from '../useApi.ts';
import { usePoll } from '../usePoll.ts';
import { Loading, Nothing, Notice } from './Notice.tsx';

// The graph library loads with the first tree, not with the page.
const TreeCanvas = lazy(() => import('./TreeCanvas.tsx').then((m) => ({ default: m.TreeCanvas })));

const POLL_MS = 15_000;
const FAILED = "The tree could not be shown. List shows the epic's beads.";

/** The value before, for as long as the new one says the same: a poll that found nothing new draws nothing. */
function useSame<T>(value: T): T {
  const kept = useRef(value);
  if (kept.current !== value && JSON.stringify(kept.current) !== JSON.stringify(value)) kept.current = value;
  return kept.current;
}

/**
 * The beads of an epic and their links as a picture. Its key is the epic, so nothing of one shows for the next. Hide closed takes beads out, and what they were linked to says so.
 * The filters only make beads pale, so no path between two others goes missing. The layout does not depend on them.
 */
export function EpicTree({ id, title, view, onError }: { id: string; title: string; view: ViewState; onError: (e: unknown) => void }) {
  const [failed, setFailed] = useState<'gone' | 'error'>();
  const failure = useCallback(
    (e: unknown) => {
      // Deleted somewhere else. The page drops the epic at its own next poll, so this is no fault to report over the next one.
      const gone = e instanceof ApiError && e.status === 404;
      setFailed(gone ? 'gone' : 'error');
      if (!gone) onError(e);
    },
    [onError],
  );
  const { data, reload } = useApi(() => getEpicTree(id).then((t) => (setFailed(undefined), t)), id, failure);
  usePoll(reload, POLL_MS);
  useOnChanged(reload);
  const tree = useSame<Tree | undefined>(data);
  if (failed === 'gone') return <Nothing>This epic is no longer there.</Nothing>;
  if (!tree) return failed ? <Notice kind="error">{FAILED}</Notice> : <Loading>Reading the tree…</Loading>;
  return (
    <WordsOnError>
      <Picture tree={tree} title={title} view={view} />
    </WordsOnError>
  );
}

/** The layout and the picture. Apart from what reads the tree, so an error in either is caught. */
function Picture({ tree, title, view }: { tree: Tree; title: string; view: ViewState }) {
  const shown = useMemo(() => visibleTree(tree, view), [tree, view]);
  const same = useSame({ nodes: shown.nodes, links: shown.links, marks: [...shown.marks] });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const layout = useMemo(() => layoutTree(shown), [same]);
  const pale = useMemo(() => new Set(isFiltering(view) ? shown.nodes.filter((n) => n.card.id !== tree.id && !matches(n.card, view)).map((n) => n.card.id) : []), [shown, view, tree]);
  const notes = treeNotes({ hidden: shown.hidden, pale: pale.size, leftOut: layout.leftOut, lost: tree.lost, gates: tree.gates });
  return (
    <>
      <Suspense fallback={<Loading>Loading the tree…</Loading>}>
        {/* What is there changes with Hide closed, so the view starts again. */}
        <TreeCanvas key={String(view.hideClosed)} title={title} tree={shown} layout={layout} pale={pale} />
      </Suspense>
      {notes.length > 0 && <p className="text-xs text-muted-foreground">{notes.join(' ')}</p>}
    </>
  );
}

/** A layout that throws or a library that cannot load or draw never takes the page down. */
class WordsOnError extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    return this.state.failed ? <Notice kind="error">{FAILED}</Notice> : this.props.children;
  }
}
