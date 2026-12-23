import { Component, Suspense, lazy, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import type { DiffFile, DiffKind } from '../../../src/core/diff.ts';
import { DIFF_VIEW_KEY, allFiles, codeHeight, diffNotes, diffTotals, fileTags, noCodeReason, othersNote, parseDiffView, statusLabel, type DiffView, type ShownDiff } from '../lib/diff.ts';
import { CHOICE } from '../lib/look.ts';
import { keepFocus } from '../keepFocus.ts';
import type { DiffState } from '../useDiff.ts';
import { Loading, Notice, Nothing } from './Notice.tsx';
import { Pill } from './Pill.tsx';
import { Button } from './ui/button.tsx';
import { Card } from './ui/card.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible.tsx';
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group.tsx';

// The renderer and its highlighter are large: they load with the first file that is opened.
const DiffCode = lazy(() => import('./DiffCode.tsx').then((m) => ({ default: m.DiffCode })));

const KINDS = [['branch', 'Branch'], ['uncommitted', 'Uncommitted']] as const;
const VIEWS = [['unified', 'Unified'], ['split', 'Split']] as const;

function storedView(): DiffView {
  try {
    return parseDiffView(localStorage.getItem(DIFF_VIEW_KEY));
  } catch {
    return 'unified';
  }
}

/** One of a few. */
function Choice<T extends string>({ label, options, value, onChoose }: { label: string; options: readonly (readonly [T, string])[]; value: T; onChoose: (v: T) => void }) {
  return (
    <ToggleGroup type="single" variant="outline" size="sm" spacing={1} aria-label={label} value={value} onValueChange={(v) => v && onChoose(v as T)}>
      {options.map(([k, text]) => (
        <ToggleGroupItem key={k} value={k} className={CHOICE}>
          {text}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

/** Which changes, what a tab adds for itself, and Refresh. Both tabs have it, and it is the same choice and the same read. */
export function DiffBar({ diff, children }: { diff: DiffState; children?: ReactNode }) {
  return (
    <div className="mb-2 flex flex-wrap items-center gap-2">
      <Choice<DiffKind> label="Changes" options={KINDS} value={diff.which} onChoose={diff.choose} />
      {children}
      <Button type="button" size="xs" variant="outline" disabled={diff.busy} onClick={(e) => (keepFocus(e.currentTarget, () => undefined), diff.read())}>
        {diff.busy ? 'Reading…' : 'Refresh'}
      </Button>
    </div>
  );
}

/** The answer in words, and `children` for the files when there are some. */
export function DiffAnswer({ diff, children }: { diff: DiffState; children: (d: ShownDiff) => ReactNode }) {
  const { answer } = diff;
  if (!answer) return <Loading>Reading the changes…</Loading>;
  if ('error' in answer) return <Notice kind="error">{answer.error}</Notice>;
  const d = answer.diff;
  if (d.state === 'none') return <Nothing role="status">{[d.message, ...(d.others ? [othersNote(d.others)] : [])].join(' ')}</Nothing>;
  return (
    <>
      <div className="mb-2 text-xs text-muted-foreground">
        {diffNotes(d).map((n) => <p key={n}>{n}</p>)}
        <p>{diffTotals(d)}</p>
      </div>
      {children(d)}
    </>
  );
}

/** `+7 −3`, in words for a screen reader. Nothing when the lines were not counted. On its own background: the grey of a row is too close to the colours. */
export function LineCounts({ f }: { f: DiffFile }) {
  if (f.added === undefined) return null;
  return (
    <span className="flex-none rounded-sm bg-background px-1 font-mono font-normal">
      <span className="text-success"><span aria-hidden="true">+{f.added}</span><span className="sr-only">{f.added} added</span></span>{' '}
      <span className="text-destructive"><span aria-hidden="true">−{f.removed}</span><span className="sr-only">{f.removed} removed</span></span>
    </span>
  );
}

/** The Diff tab beside the session: the code of the changes, one file under the other, each closed until it is opened. */
export function DiffTab({ diff }: { diff: DiffState }) {
  const [view, setView] = useState<DiffView>(storedView);
  const chooseView = (v: DiffView) => {
    setView(v);
    try {
      localStorage.setItem(DIFF_VIEW_KEY, v);
    } catch {
      // Not remembered, still applied.
    }
  };
  const files = diff.answer && 'diff' in diff.answer && diff.answer.diff.state === 'diff' ? diff.answer.diff.files : [];
  const all = allFiles(files, diff.open);
  return (
    <>
      <div className="diffbar border-b">
        <DiffBar diff={diff}>
          <Choice label="View" options={VIEWS} value={view} onChoose={chooseView} />
          <Button type="button" size="xs" variant="outline" disabled={!all} onClick={diff.toggleAll}>
            {all === 'collapse' ? 'Collapse all' : 'Expand all'}
          </Button>
        </DiffBar>
      </div>
      <div className="dbody" aria-busy={diff.busy}>
        <DiffAnswer diff={diff}>{(d) => <Files d={d} diff={diff} view={view} />}</DiffAnswer>
      </div>
    </>
  );
}

function Files({ d, diff, view }: { d: ShownDiff; diff: DiffState; view: DiffView }) {
  const list = useRef<HTMLDivElement>(null);
  // Pressed in the tree: that file comes to the top, with the focus on its name.
  useEffect(() => {
    const path = diff.takeWanted();
    if (path === undefined) return;
    const file = [...list.current!.children].find((el) => el.getAttribute('data-diff-file') === path);
    file?.scrollIntoView({ block: 'start' });
    file?.querySelector<HTMLElement>('[data-diff-name]')?.focus({ preventScroll: true });
  });
  return (
    <div ref={list}>
      {d.files.map((f) => (
        <FileSection key={f.path} f={f} view={view} open={diff.open.has(f.path)} onToggle={() => diff.toggle(f.path)} reason={!d.tooLarge ? noCodeReason(f) : f.path === diff.current ? 'This diff is too large to show here.' : undefined} />
      ))}
    </div>
  );
}

function FileSection({ f, view, open, onToggle, reason }: { f: DiffFile; view: DiffView; open: boolean; onToggle: () => void; reason: string | undefined }) {
  const name = <bdi className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{f.from === undefined ? f.path : `${f.from} → ${f.path}`}</bdi>;
  return (
    <Card role="region" className="mb-2 scroll-mt-1 gap-0 rounded-lg py-0 ring-border max-[900px]:scroll-mt-10" aria-label={f.path} data-diff-file={f.path}>
      <Collapsible open={open} onOpenChange={onToggle}>
        <div className="flex items-center gap-2 px-2 py-1 text-xs">
          <h4 className="flex min-w-0 flex-1 font-mono">
            {f.patch === undefined ? (
              <span tabIndex={-1} data-diff-name className="flex min-w-0 rounded-sm focus-visible:outline-2 focus-visible:outline-ring">{name}</span>
            ) : (
              <CollapsibleTrigger asChild>
                <Button type="button" variant="ghost" size="xs" data-diff-name className="-ml-1 h-auto min-h-6 min-w-0 shrink justify-start px-1 text-left font-normal whitespace-normal not-hover:aria-expanded:bg-transparent">
                  {open ? <ChevronDownIcon aria-hidden="true" /> : <ChevronRightIcon aria-hidden="true" />}
                  {name}
                </Button>
              </CollapsibleTrigger>
            )}
          </h4>
          <Pill>{statusLabel(f)}</Pill>
          {fileTags(f).map((t) => <Pill key={t}>{t}</Pill>)}
          <LineCounts f={f} />
        </div>
        {reason && <p className="px-2 py-1 text-xs text-muted-foreground">{reason}</p>}
        {f.patch !== undefined && (
          <CollapsibleContent className="border-t">
            <WhenNear height={codeHeight(f.patch, view)}>
              <PlainOnError key={f.patch} patch={f.patch}>
                <Suspense fallback={<Loading className="px-2 py-1" />}>
                  <DiffCode patch={f.patch} view={view} />
                </Suspense>
              </PlainOnError>
            </WhenNear>
          </CollapsibleContent>
        )}
      </Collapsible>
    </Card>
  );
}

/** How far from the part on screen code is drawn. */
const NEAR = '800px';

/**
 * Draws its children once they are near the part on screen, and keeps their room until then: with every file of a long
 * diff open, drawing them all at once would hold up the page for seconds. What is drawn and far away stays in the page,
 * and the browser leaves out its layout and paint, else each step of the scroll costs more than the last.
 */
function WhenNear({ height, children }: { height: number; children: ReactNode }) {
  const [near, setNear] = useState(false);
  const room = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (near) return;
    // scrollMargin, not rootMargin: the list scrolls inside the drawer. TypeScript's DOM types may not have it yet.
    const seen = new IntersectionObserver((all) => all.some((e) => e.isIntersecting) && setNear(true), { scrollMargin: NEAR } as IntersectionObserverInit);
    seen.observe(room.current!);
    return () => seen.disconnect();
  }, [near]);
  return (
    <div ref={room} style={near ? { contentVisibility: 'auto', containIntrinsicHeight: `auto ${height}px` } : { height }}>
      {near && children}
    </div>
  );
}

/** Shows the patch as plain text when the renderer cannot load or cannot read it, so one file never takes the page down. */
class PlainOnError extends Component<{ patch: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return <pre className="overflow-x-auto px-2 py-1 font-mono text-xs">{this.props.patch}</pre>;
  }
}
