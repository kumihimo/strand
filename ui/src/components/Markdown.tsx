import { Children, isValidElement, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from 'cn';
import { markdownHref, remarkLineBreaks, riskLevel, type RiskLevel } from '../lib/markdown.ts';
import { Badge } from './ui/badge.tsx';
import { Checkbox } from './ui/checkbox.tsx';
import { Separator } from './ui/separator.tsx';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table.tsx';

/** The text inside rendered children, for telling a risk cell from any other. */
function textOf(node: ReactNode): string {
  return Children.toArray(node)
    .map((c) => (typeof c === 'string' || typeof c === 'number' ? String(c) : isValidElement<{ children?: ReactNode }>(c) ? textOf(c.props.children) : ''))
    .join('');
}

const RISK_VARIANT = { low: 'success', medium: 'warning', high: 'destructive' } as const satisfies Record<RiskLevel, string>;

/** A table cell; one that holds only a risk level (low, medium, high, or a combination) shows it as a coloured pill. */
function Cell({ head, children }: { head?: boolean; children?: ReactNode }) {
  const level = riskLevel(textOf(children));
  const body = level ? <Badge variant={RISK_VARIANT[level]} data-risk={level}>{children}</Badge> : children;
  const Comp = head ? TableHead : TableCell;
  return <Comp className={cn("whitespace-normal [overflow-wrap:anywhere]", !head && "align-top")}>{body}</Comp>;
}

/**
 * Elements map to the theme's type and to shadcn components (ADR 0026). Raw HTML in the text is never rendered:
 * react-markdown shows it as text, as no raw-HTML plugin is loaded. A link is live only when markdownHref allows it,
 * and opens outside the cockpit (the desktop app hands a new window to the default browser).
 */
const COMPONENTS: Components = {
  h1: ({ children }) => <h3 className="mt-3 mb-1.5 text-base font-semibold first:mt-0">{children}</h3>,
  h2: ({ children }) => <h4 className="mt-3 mb-1.5 text-sm font-semibold first:mt-0">{children}</h4>,
  h3: ({ children }) => <h5 className="mt-2.5 mb-1 text-sm font-medium first:mt-0">{children}</h5>,
  h4: ({ children }) => <h6 className="mt-2 mb-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground first:mt-0">{children}</h6>,
  h5: ({ children }) => <h6 className="mt-2 mb-1 text-xs font-semibold first:mt-0">{children}</h6>,
  h6: ({ children }) => <h6 className="mt-2 mb-1 text-xs font-medium first:mt-0">{children}</h6>,
  p: ({ children }) => <p className="mb-2 [overflow-wrap:anywhere]">{children}</p>,
  ul: ({ children, className }) => <ul className={cn('mb-2 pl-5', className?.includes('contains-task-list') ? 'list-none pl-1' : 'list-disc')}>{children}</ul>,
  ol: ({ children }) => <ol className="mb-2 list-decimal pl-5">{children}</ol>,
  li: ({ children }) => <li className="mb-0.5 [overflow-wrap:anywhere]">{children}</li>,
  blockquote: ({ children }) => <blockquote className="mb-2 border-l-2 pl-3 text-muted-foreground">{children}</blockquote>,
  hr: () => <Separator className="my-3" />,
  pre: ({ children }) => <pre className="mb-2 overflow-x-auto rounded-lg border bg-muted px-2.5 py-2 font-mono text-xs">{children}</pre>,
  code: ({ children, className }) =>
    className?.startsWith('language-') || String(children).includes('\n') ? (
      <code className="font-mono">{children}</code>
    ) : (
      <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">{children}</code>
    ),
  a: ({ href, children }) => {
    const url = markdownHref(href);
    return url ? (
      <a href={url} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2">{children}</a>
    ) : (
      <span className="underline decoration-dotted underline-offset-2" title="Not a web link">{children}</span>
    );
  },
  // Images would load from anywhere: show the alt text instead.
  img: ({ alt }) => <span className="text-muted-foreground">[image{alt ? `: ${alt}` : ''}]</span>,
  input: ({ checked }) => <Checkbox checked={!!checked} disabled aria-label={checked ? 'Done' : 'Not done'} className="mr-1.5 align-middle" />,
  table: ({ children }) => <Table className="mb-2 text-xs">{children}</Table>,
  thead: ({ children }) => <TableHeader>{children}</TableHeader>,
  tbody: ({ children }) => <TableBody>{children}</TableBody>,
  tr: ({ children }) => <TableRow>{children}</TableRow>,
  th: ({ children }) => <Cell head>{children}</Cell>,
  td: ({ children }) => <Cell>{children}</Cell>,
};

const PLUGINS = [remarkGfm, remarkLineBreaks];

/**
 * A bead's description or spec, rendered from Markdown (GitHub flavour: tables, task lists, strikethrough), with a
 * single newline kept as a line break.
 */
export function Markdown({ text, className, id }: { text: string; className?: string; id?: string }) {
  return (
    <div id={id} className={cn('text-sm', className)}>
      <ReactMarkdown remarkPlugins={PLUGINS} components={COMPONENTS}>{text}</ReactMarkdown>
    </div>
  );
}
