import { Component, Suspense, lazy, useEffect, useId, useState, type ReactNode } from 'react';
import { cn } from 'cn';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import type { BeadDiff, DiffFile, DiffKind } from '../../../src/core/diff.ts';
import { getDiff } from '../api.ts';
import { DIFF_VIEW_KEY, diffNotes, diffTotals, noCodeReason, openAtFirst, othersNote, parseDiffView, statusLabel, type DiffView, type ShownDiff } from '../lib/diff.ts';
import { messageOf } from '../lib/errors.ts';
import { IconButton } from './IconButton.tsx';
import { Pill } from './Pill.tsx';
import { Button } from './ui/button.tsx';

// The renderer and its highlighter are large: they load with the first diff, not with the board.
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

/** Buttons of which one is pressed. */
function Choice<T extends string>({ label, options, value, onChoose }: { label: string; options: readonly (readonly [T, string])[]; value: T; onChoose: (v: T) => void }) {
  return (
    <span className="flex gap-1" role="group" aria-label={label}>
      {options.map(([k, text]) => (
        <Button key={k} type="button" size="xs" variant={k === value ? 'secondary' : 'outline'} className={cn(k === value && 'font-semibold')} aria-pressed={k === value} onClick={() => onChoose(k)}>
          {text}
        </Button>
      ))}
    </span>
  );
}

type Answer = { which: DiffKind; diff: BeadDiff } | { which: DiffKind; error: string };

/** The Diff tab: what the bead's branch changed, or the repo folder's uncommitted changes. Read when shown and on Refresh. */
export function DiffTab({ id }: { id: string }) {
  const [which, setWhich] = useState<DiffKind>('branch');
  const [view, setView] = useState<DiffView>(storedView);
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState(true);
  const [answer, setAnswer] = useState<Answer>();
  useEffect(() => {
    let live = true;
    setBusy(true);
    getDiff(id, which)
      .then(
        (diff) => live && setAnswer({ which, diff }),
        (e) => live && setAnswer({ which, error: messageOf(e) }),
      )
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [id, which, tick]);
  const chooseView = (v: DiffView) => {
    setView(v);
    try {
      localStorage.setItem(DIFF_VIEW_KEY, v);
    } catch {
      // Not remembered, still applied.
    }
  };
  const cur = answer?.which === which ? answer : undefined;
  return (
    <div aria-busy={busy}>
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <Choice label="Diff" options={KINDS} value={which} onChoose={setWhich} />
        <Choice label="View" options={VIEWS} value={view} onChoose={chooseView} />
        <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => setTick((t) => t + 1)}>
          {busy ? 'Reading…' : 'Refresh'}
        </Button>
      </div>
      {!cur && <p className="text-xs text-muted-foreground" role="status">Reading the diff…</p>}
      {cur && 'error' in cur && <p className="text-destructive" role="alert">{cur.error}</p>}
      {cur && 'diff' in cur && (cur.diff.state === 'none' ? <p className="text-xs text-muted-foreground" role="status">{[cur.diff.message, ...(cur.diff.others ? [othersNote(cur.diff.others)] : [])].join(' ')}</p> : <Files key={which} d={cur.diff} view={view} />)}
    </div>
  );
}

function Files({ d, view }: { d: ShownDiff; view: DiffView }) {
  // The files the viewer opened or closed. The others follow openAtFirst, also after a refresh.
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  const first = openAtFirst(d.files);
  return (
    <>
      <div className="mb-2 text-xs text-muted-foreground">
        {diffNotes(d).map((n) => <p key={n}>{n}</p>)}
        <p>{diffTotals(d)}</p>
      </div>
      {d.files.map((f) => {
        const open = toggled.get(f.path) ?? first.has(f.path);
        return <FileSection key={f.path} f={f} view={view} open={open} onToggle={() => setToggled(new Map(toggled).set(f.path, !open))} listOnly={d.tooLarge === true} />;
      })}
    </>
  );
}

function FileSection({ f, view, open, onToggle, listOnly }: { f: DiffFile; view: DiffView; open: boolean; onToggle: () => void; listOnly: boolean }) {
  const body = useId();
  const reason = listOnly ? undefined : noCodeReason(f);
  const name = f.from === undefined ? f.path : `${f.from} → ${f.path}`;
  return (
    // relative: the sr-only words are absolute, and without it they lengthen the document.
    <section className="relative mb-2 overflow-hidden rounded-lg border" aria-label={f.path} data-diff-file={f.path}>
      <div className="flex items-center gap-2 bg-muted px-2 py-1 text-xs">
        {f.patch !== undefined && (
          <IconButton icon={open ? ChevronDownIcon : ChevronRightIcon} label={`${open ? 'Hide' : 'Show'} ${f.path}`} aria-expanded={open} aria-controls={open ? body : undefined} onClick={onToggle} />
        )}
        <h4 className="min-w-0 flex-1 font-mono [overflow-wrap:anywhere]">{name}</h4>
        <Pill>{statusLabel(f)}</Pill>
        {f.binary && <Pill>binary</Pill>}
        {f.added !== undefined && (
          <span className="flex-none font-mono">
            <span className="text-success"><span aria-hidden="true">+{f.added}</span><span className="sr-only">{f.added} added</span></span>{' '}
            <span className="text-destructive"><span aria-hidden="true">−{f.removed}</span><span className="sr-only">{f.removed} removed</span></span>
          </span>
        )}
      </div>
      {reason && <p className="px-2 py-1 text-xs text-muted-foreground">{reason}</p>}
      {f.patch !== undefined && open && (
        <div id={body}>
          <PlainOnError key={f.patch} patch={f.patch}>
            <Suspense fallback={<p className="px-2 py-1 text-xs text-muted-foreground">Loading…</p>}>
              <DiffCode patch={f.patch} view={view} />
            </Suspense>
          </PlainOnError>
        </div>
      )}
    </section>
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
