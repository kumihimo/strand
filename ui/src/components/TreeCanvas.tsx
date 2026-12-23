import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from 'react';
import { cn } from 'cn';
import { MaximizeIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react';
import { Handle, Position, ReactFlow, type Edge, type EdgeProps, type Node, type NodeProps, type ReactFlowInstance } from '@xyflow/react';
import '@xyflow/react/base.css';
import type { TreeLinkKind, TreeNode } from '../../../src/cockpit/epic-tree.ts';
import { FORCED_EDGE } from '../lib/look.ts';
import { beadHref } from '../lib/route.ts';
import {
  LINES, READABLE, ZOOM, beadName, hiddenText, nextBead, reveal, stageText, treeView, underText, wholeView,
  type PlacedLine, type TreeLayout, type TreeViewport, type VisibleTree,
} from '../lib/tree.ts';
import { useCurrentRoute } from '../useRoute.ts';
import { BeadHover } from './BeadHover.tsx';
import { EpicEdge, EpicPill } from './EpicDot.tsx';
import { IconButton } from './IconButton.tsx';
import { Pill } from './Pill.tsx';
import { Card } from './ui/card.tsx';

type BeadData = { node: TreeNode; name: string; pale: boolean; hidden?: string };
type BeadFlow = Node<BeadData, 'bead'>;
type BoxFlow = Node<{ count: number }, 'box'>;
type LineFlow = Edge<{ line: PlacedLine }, 'line'>;
type Flow = ReactFlowInstance<BeadFlow | BoxFlow, LineFlow>;

/** The one bead that Tab stops at, and what a bead does with a key and with the focus. */
const Keys = createContext<{ stop: string; onKey: (id: string, e: KeyboardEvent) => void; onFocus: (id: string, e: FocusEvent<HTMLElement>) => void; onBlur: (e: FocusEvent<HTMLElement>) => void }>({ stop: '', onKey: () => {}, onFocus: () => {}, onBlur: () => {} });
/** The prefix of the ids of the ends of the lines. */
const Ends = createContext('');

/**
 * A bead of the tree: a link that opens it, as a card on the Board is, with the same edge. An epic has its
 * type in its colour. One from outside the epic says so and has a dashed border. One the filters do not match is grey and
 * has no colour of an epic.
 */
function BeadNode({ data: { node, name, pale, hidden } }: NodeProps<BeadFlow>) {
  const route = useCurrentRoute();
  const { stop, onKey, onFocus, onBlur } = useContext(Keys);
  const { card, outside } = node;
  const under = underText(node);
  const epic = card.type === 'epic' ? { id: card.id, colour: card.colour } : card.epic;
  const selected = route.beadId === card.id;
  return (
    <>
      <Handles />
      <BeadHover id={card.id} named>
        <a
          className="pointer-events-auto block h-full cursor-pointer rounded-lg text-inherit no-underline outline-offset-2 focus-visible:outline-3 focus-visible:outline-foreground"
          href={beadHref(route, card.id)}
          aria-label={name}
          aria-current={selected ? 'true' : undefined}
          data-bead-id={card.id}
          draggable={false}
          tabIndex={stop === card.id ? 0 : -1}
          onKeyDown={(e) => onKey(card.id, e)}
          onFocus={(e) => onFocus(card.id, e)}
          onBlur={onBlur}
        >
          <Card
            size="sm"
            className={cn(
              // Lines end at a box, so its outline is stronger than that of a card on the Board.
              'relative h-full gap-0.5 px-2.5 py-1.5 ring-foreground/30 hover:ring-foreground/50',
              FORCED_EDGE,
              epic && 'pl-3.5',
              outside && 'border-2 border-dashed border-foreground/60 forced-colors:border-dashed',
              pale && 'bg-background text-muted-foreground',
              selected && 'ring-3 ring-foreground hover:ring-foreground forced-colors:border-3 forced-colors:border-[Highlight]',
            )}
          >
            {epic && !pale && <EpicEdge epic={epic} />}
            <div className="flex items-center gap-1.5 font-mono text-xs text-muted-foreground">
              <span className="truncate">{card.id}</span>
              <span className="spacer" />
              {outside && <Pill variant={pale ? 'muted' : 'secondary'}>Outside</Pill>}
            </div>
            <div className={cn('line-clamp-2 leading-tight [overflow-wrap:anywhere]', !pale && 'font-medium')}>{card.title}</div>
            <div className="mt-auto flex items-center gap-1 overflow-hidden">
              {epic && card.type === 'epic' && !pale ? <EpicPill epic={epic}>{card.type}</EpicPill> : <Pill className="min-w-0 shrink">{card.type}</Pill>}
              <Pill variant={pale ? 'muted' : 'secondary'}>{stageText(node)}</Pill>
              {under && <span className="truncate text-xs text-muted-foreground">{under}</span>}
            </div>
            {hidden && <div className="truncate text-xs text-muted-foreground">{hidden}</div>}
          </Card>
        </a>
      </BeadHover>
    </>
  );
}

function BoxNode({ data }: NodeProps<BoxFlow>) {
  return (
    <div className="h-full rounded-xl border border-foreground/40 px-3 py-2 text-xs text-muted-foreground">
      <Handles />
      {data.count} beads with no links to others
    </div>
  );
}

/** A line of a kind, in the picture and in the legend. */
function Line({ kind, d }: { kind: TreeLinkKind; d: string }) {
  const ends = useContext(Ends);
  const { colour, width, dash, end } = LINES[kind];
  return <path d={d} fill="none" strokeLinecap="round" strokeWidth={width} strokeDasharray={dash} style={{ stroke: `var(${colour})` }} markerEnd={end && `url(#${ends}${end})`} />;
}

function LineEdge({ data }: EdgeProps<LineFlow>) {
  const { kind, path, label } = data!.line;
  return (
    <>
      <Line kind={kind} d={path} />
      {label && (
        <text x={label.x} y={label.y} textAnchor="middle" dominantBaseline="middle" className="fill-destructive stroke-background stroke-4 text-xs font-medium [paint-order:stroke]">
          cycle
        </text>
      )}
    </>
  );
}

const NODE_TYPES = { bead: BeadNode, box: BoxNode };
const EDGE_TYPES = { line: LineEdge };
/** Not the id of a bead: those have no spaces. */
const BOX_ID = 'no links';

/**
 * The paths are the layout's own, but the library draws no line without a handle at both its ends. It takes them from
 * the data for the first frame and measures these after.
 */
const Handles = () => (
  <>
    <Handle type="target" position={Position.Left} isConnectable={false} className="invisible" />
    <Handle type="source" position={Position.Right} isConnectable={false} className="invisible" />
  </>
);
const handles = (w: number, h: number) => [
  { type: 'target' as const, position: Position.Left, x: 0, y: h / 2, width: 1, height: 1 },
  { type: 'source' as const, position: Position.Right, x: w, y: h / 2, width: 1, height: 1 },
];
const placed = (r: { x: number; y: number; w: number; h: number }) => ({ position: { x: r.x, y: r.y }, width: r.w, height: r.h, measured: { width: r.w, height: r.h }, handles: handles(r.w, r.h) });
/** The library calls every node and line a "node" or an "edge" to a screen reader. The links in them say what they are. */
const QUIET_NODE = { ariaRole: 'presentation' as const, domAttributes: { 'aria-roledescription': undefined } };
const QUIET_LINE = { ariaRole: 'presentation' as const, ariaLabel: undefined, domAttributes: { 'aria-hidden': true, 'aria-roledescription': undefined } };

/** With less of the picture on the screen than this, the first view is that of a page scrolled to it. */
const MIN_SEEN = 160;

const moveMs = () => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 150);

/** The picture of an epic's beads, drawn with React Flow (ADR 0051). Loaded lazily by EpicTree. */
export function TreeCanvas({ title, tree, layout, pale }: { title: string; tree: VisibleTree; layout: TreeLayout; pale: ReadonlySet<string> }) {
  const { beadId } = useCurrentRoute();
  const id = useId();
  const host = useRef<HTMLDivElement>(null);
  const flow = useRef<Flow>(undefined);
  const [start, setStart] = useState<TreeViewport>();
  const [last, setLast] = useState(tree.id);
  /** The bead with the focus, also when a poll has just taken it out. */
  const at = useRef<string>(undefined);
  const now = useRef(layout);
  now.current = layout;

  /** Bring a bead into view. `least`: zoom in to this first. */
  const show = useCallback((bead: string, least = 0, ms = moveMs()) => {
    const at = now.current.nodes.find((n) => n.id === bead);
    const el = host.current;
    if (!at || !el || !flow.current) return;
    const to = reveal(at, flow.current.getViewport(), el.clientWidth, el.clientHeight, least);
    if (to) void flow.current.setViewport(to, { duration: ms });
  }, []);

  // The first view needs the size of the room, so the picture is drawn after that is known, in the same frame.
  useLayoutEffect(() => {
    const el = host.current!;
    const { clientWidth: w, clientHeight: h } = el;
    // It can be nearly as high as the page, so before the page is scrolled to it only its top may show.
    const seen = (el.closest('main')?.getBoundingClientRect().bottom ?? Infinity) - el.getBoundingClientRect().top;
    const view = treeView(layout, w, h, seen > MIN_SEEN ? Math.min(h, seen) : h);
    const open = layout.nodes.find((n) => n.id === beadId);
    setStart((open && reveal(open, view, w, h)) ?? view);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // React Flow puts each line in a picture of its own, which would be one more thing with no name. The beads name their lines.
  useLayoutEffect(() => {
    host.current!.querySelector('.react-flow__edges')?.setAttribute('aria-hidden', 'true');
  }, [start]);

  // The focused bead is gone: the epic is always there. This is before the library takes the bead off the page.
  useEffect(() => {
    if (!at.current || layout.nodes.some((n) => n.id === at.current)) return;
    at.current = undefined;
    const on = document.activeElement;
    if (on === document.body || host.current!.contains(on)) host.current!.querySelector<HTMLElement>(`[data-bead-id="${CSS.escape(tree.id)}"]`)?.focus({ preventScroll: true });
  }, [layout, tree.id]);

  // The drawer makes the page shorter, and it can be sized: the open bead stays in view.
  useEffect(() => {
    if (!beadId || !now.current.nodes.some((n) => n.id === beadId)) return;
    const el = host.current!;
    el.scrollIntoView({ block: 'nearest' });
    show(beadId);
    // The drawer takes its size after it opens.
    const seen = new ResizeObserver(() => {
      el.scrollIntoView({ block: 'nearest' });
      show(beadId, 0, 0);
    });
    seen.observe(el);
    return () => seen.disconnect();
  }, [beadId, show]);

  const stop = layout.nodes.some((n) => n.id === last) ? last : tree.id;
  const keys = useMemo(
    () => ({
      stop,
      onKey: (from: string, e: KeyboardEvent) => {
        if (e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) return;
        const to = nextBead(now.current, from, e.key);
        // At an edge the page does not scroll away under the focus.
        if (to || e.key.startsWith('Arrow')) e.preventDefault();
        if (to) host.current!.querySelector<HTMLElement>(`[data-bead-id="${CSS.escape(to)}"]`)?.focus({ preventScroll: true });
      },
      onFocus: (bead: string, e: FocusEvent<HTMLElement>) => {
        setLast(bead);
        at.current = bead;
        // By the keyboard, not by a press: the bead is made large enough to read, with its outline.
        if (!e.currentTarget.matches(':focus-visible')) return;
        host.current!.scrollIntoView({ block: 'nearest' });
        show(bead, READABLE);
      },
      onBlur: (e: FocusEvent<HTMLElement>) => {
        // When the window loses the focus, the bead still has it in the page.
        if (document.activeElement !== e.currentTarget) at.current = undefined;
      },
    }),
    [stop, show],
  );

  const nodes = useMemo((): (BeadFlow | BoxFlow)[] => {
    const cycle = new Set(layout.lines.flatMap((l) => (l.cycle ? [l.from, l.to] : [])));
    const byId = new Map(tree.nodes.map((n) => [n.card.id, n]));
    const beads = layout.nodes.map((p): BeadFlow => {
      const node = byId.get(p.id)!;
      const off = pale.has(p.id);
      return { id: p.id, type: 'bead', ...placed(p), ...QUIET_NODE, data: { node, name: beadName(node, tree, off, cycle.has(p.id)), pale: off, hidden: hiddenText(tree.marks.get(p.id)) } };
    });
    return layout.box ? [{ id: BOX_ID, type: 'box', zIndex: -1, ...placed(layout.box), ...QUIET_NODE, data: { count: layout.box.count } }, ...beads] : beads;
  }, [tree, layout, pale]);
  const edges = useMemo(() => layout.lines.map((line): LineFlow => ({ id: line.id, type: 'line', source: line.from, target: line.to || BOX_ID, ...QUIET_LINE, data: { line } })), [layout]);

  const whole = () => void flow.current?.setViewport(wholeView(layout, host.current!.clientWidth, host.current!.clientHeight), { duration: moveMs() });
  return (
    <Ends value={id}>
      <div className="treelines mb-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
        <svg aria-hidden="true" className="absolute size-0">
          <defs>
            <marker id={`${id}arrow`} markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="12" refX="2" refY="6" orient="auto"><path d="M0 0L10 6L0 12z" style={{ fill: `var(${LINES.blocks.colour})` }} /></marker>
            <marker id={`${id}dot`} markerUnits="userSpaceOnUse" markerWidth="8" markerHeight="8" refX="4" refY="4"><circle cx="4" cy="4" r="4" style={{ fill: `var(${LINES.parent.colour})` }} /></marker>
          </defs>
        </svg>
        {(Object.keys(LINES) as TreeLinkKind[]).map((kind) => (
          <span key={kind} className="inline-flex items-center gap-1.5" data-line-kind={kind}>
            <svg aria-hidden="true" width="44" height="12"><Line kind={kind} d="M2 6H34" /></svg>
            {LINES[kind].says}
          </span>
        ))}
        <span className="ml-auto inline-flex gap-1">
          <IconButton icon={ZoomOutIcon} label="Zoom out" variant="outline" onClick={() => void flow.current?.zoomOut({ duration: moveMs() })} />
          <IconButton icon={ZoomInIcon} label="Zoom in" variant="outline" onClick={() => void flow.current?.zoomIn({ duration: moveMs() })} />
          <IconButton icon={MaximizeIcon} label="Show all" variant="outline" onClick={whole} />
        </span>
      </div>
      <p id={`${id}help`} className="sr-only">Each bead here names its links, also those to beads outside the epic. List, before this, is a table of the epic's own beads. The arrow keys go from bead to bead, Home goes to the epic, and Enter opens a bead.</p>
      <div ref={host} className="treecanvas treelines overflow-hidden rounded-lg border bg-background">
        {start && (
          <Keys value={keys}>
            <ReactFlow
              aria-label={`Tree of ${title}`}
              aria-describedby={`${id}help`}
              nodes={nodes}
              edges={edges}
              nodeTypes={NODE_TYPES}
              edgeTypes={EDGE_TYPES}
              defaultViewport={start}
              onInit={(f) => void (flow.current = f)}
              minZoom={ZOOM.min}
              maxZoom={ZOOM.max}
              // It only shows: nothing in it is moved, linked, picked or deleted, and the keys are ours.
              nodesDraggable={false}
              nodesConnectable={false}
              nodesFocusable={false}
              edgesFocusable={false}
              elementsSelectable={false}
              disableKeyboardA11y
              deleteKeyCode={null}
              selectionKeyCode={null}
              multiSelectionKeyCode={null}
              panActivationKeyCode={null}
              zoomActivationKeyCode={null}
              // The wheel scrolls the page. With Ctrl, which a pinch on a touchpad sends too, it zooms.
              zoomOnScroll={false}
              preventScrolling={false}
              zoomOnDoubleClick={false}
              // It would lie over a bead when the page is short. It is under the picture instead, always.
              proOptions={{ hideAttribution: true }}
            />
          </Keys>
        )}
      </div>
      <div className="mt-1.5 flex gap-4 text-xs text-muted-foreground">
        <p>Drag to move. Hold Ctrl and turn the wheel to zoom.</p>
        <a href="https://reactflow.dev" target="_blank" rel="noopener noreferrer" className="ml-auto whitespace-nowrap underline underline-offset-2">React Flow</a>
      </div>
    </Ends>
  );
}
