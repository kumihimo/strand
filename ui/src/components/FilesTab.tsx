import { useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { cn } from 'cn';
import { ChevronDownIcon, ChevronRightIcon } from 'lucide-react';
import { fileTags, statusLabel, type ShownDiff } from '../lib/diff.ts';
import { fileTree, nodeLabel, treeMove, treeRows, type TreeNode } from '../lib/file-tree.ts';
import type { DiffState } from '../useDiff.ts';
import { DiffAnswer, DiffBar, LineCounts } from './DiffTab.tsx';
import { Pill } from './Pill.tsx';
import { Button } from './ui/button.tsx';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible.tsx';

/** The Files tab: the changed files by folder, with no code. A press on a file goes to it in the Diff tab. */
export function FilesTab({ diff, onFile }: { diff: DiffState; onFile: (path: string) => void }) {
  return (
    <div aria-busy={diff.busy}>
      <DiffBar diff={diff} />
      <DiffAnswer diff={diff}>{(d) => <FileTree d={d} diff={diff} onFile={onFile} />}</DiffAnswer>
    </div>
  );
}

/** The look of a row: full width, at the left, as high as its name needs. The one in the Diff tab stands out as a pressed choice does. */
const ROW = 'h-auto min-h-6 w-full min-w-0 shrink justify-start gap-2 py-0.5 pr-1 text-left font-normal whitespace-normal not-hover:aria-expanded:bg-transparent';
const CURRENT = 'aria-[current]:bg-secondary aria-[current]:font-semibold aria-[current]:text-secondary-foreground forced-colors:aria-[current]:border-3 forced-colors:aria-[current]:border-[Highlight]';
/** One level in. Deep trees stop moving right, so the names keep their room. */
const indent = (level: number) => ({ paddingLeft: 4 + Math.min(level - 1, 10) * 14 });

function FileTree({ d, diff, onFile }: { d: ShownDiff; diff: DiffState; onFile: (path: string) => void }) {
  const tree = useRef<HTMLDivElement>(null);
  const nodes = useMemo(() => fileTree(d.files), [d.files]);
  const rows = useMemo(() => treeRows(nodes, diff.folded), [nodes, diff.folded]);
  // The one row that Tab goes to: where the focus last was, else the first.
  const [last, setLast] = useState<string>();
  const stop = rows.some((r) => r.key === last) ? last : rows[0]?.key;

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.altKey || e.metaKey || stop === undefined) return;
    const move = treeMove(rows, stop, e.key);
    if (!move) return;
    e.preventDefault();
    if ('fold' in move) return diff.fold(move.fold);
    // The rows on screen are in this order: a folded folder has none of its own.
    tree.current!.querySelectorAll<HTMLElement>('[role="treeitem"]')[rows.findIndex((r) => r.key === move.go)]?.focus();
  };

  const draw = (n: TreeNode, i: number, all: readonly TreeNode[], level: number) => {
    const item = { role: 'treeitem', variant: 'ghost', size: 'xs', type: 'button', 'aria-label': nodeLabel(n), 'aria-level': level, 'aria-posinset': i + 1, 'aria-setsize': all.length, tabIndex: n.key === stop ? 0 : -1, onFocus: () => setLast(n.key), style: indent(level) } as const;
    if (n.kind === 'file') {
      const f = n.file;
      return (
        <Button key={n.key} {...item} className={cn(ROW, CURRENT)} aria-current={f.path === diff.current || undefined} data-tree-file={f.path} onClick={() => onFile(f.path)}>
          <span className="min-w-0 flex-1 pl-5 font-mono whitespace-pre-wrap [overflow-wrap:anywhere]">
            <bdi>{n.name}</bdi>
            {f.from !== undefined && <span className="text-muted-foreground"> from <bdi>{f.from}</bdi></span>}
          </span>
          <Pill>{statusLabel(f)}</Pill>
          {fileTags(f).map((t) => <Pill key={t}>{t}</Pill>)}
          <LineCounts f={f} />
        </Button>
      );
    }
    const open = !diff.folded.has(n.key);
    return (
      <Collapsible key={n.key} open={open} onOpenChange={() => diff.fold(n.key)}>
        <CollapsibleTrigger asChild>
          <Button {...item} className={ROW} aria-expanded={open}>
            {open ? <ChevronDownIcon aria-hidden="true" /> : <ChevronRightIcon aria-hidden="true" />}
            <bdi className="min-w-0 font-mono whitespace-pre-wrap [overflow-wrap:anywhere]">{n.name}</bdi>
          </Button>
        </CollapsibleTrigger>
        <CollapsibleContent role="group">{n.children.map((c, k, siblings) => draw(c, k, siblings, level + 1))}</CollapsibleContent>
      </Collapsible>
    );
  };

  return (
    <div ref={tree} role="tree" aria-label="Changed files" onKeyDown={onKeyDown}>
      {nodes.map((n, i) => draw(n, i, nodes, 1))}
    </div>
  );
}
