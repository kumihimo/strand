// Rules for the Markdown in a bead's description and spec. Pure: unit-tested and shared by the Markdown component.
import { externalUrl } from '../../../src/core/links.ts';

export type RiskLevel = 'low' | 'medium' | 'high';

const RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };
const WORD: Record<string, RiskLevel> = { low: 'low', med: 'medium', medium: 'medium', high: 'high' };

/**
 * The level of a risk matrix cell: a cell that is only low, medium (med) or high, or a few of them joined by
 * `/`, `×`, `x`, `*` or `-` ("medium/high", "low × medium"), which takes the highest. Any other text is undefined.
 */
export function riskLevel(text: string): RiskLevel | undefined {
  const words = text.trim().toLowerCase().split(/\s*(?:[/×*-]|\s+x\s+|\s+)\s*/).filter(Boolean);
  if (words.length === 0) return undefined;
  let top: RiskLevel | undefined;
  for (const w of words) {
    const l = WORD[w];
    if (!l) return undefined;
    if (!top || RANK[l] > RANK[top]) top = l;
  }
  return top;
}

/** A link in Markdown is live only when it is an http(s) URL with a host and no credentials (src/core/links.ts). */
export function markdownHref(href: string | undefined): string | undefined {
  return href === undefined ? undefined : externalUrl(href);
}

/** The part of an mdast node that splitBreaks reads. */
export type MdNode = { type: string; value?: string; children?: MdNode[] };

/**
 * Turns each newline inside a text node into a line break node, in place. Bead text is written line by line
 * ("Given ... / When ... / Then ..."), and plain Markdown would join those lines into one paragraph. Code keeps
 * its newlines, as only `text` nodes are split.
 */
export function splitBreaks(node: MdNode): void {
  if (!node.children) return;
  const out: MdNode[] = [];
  for (const c of node.children) {
    if (c.type === 'text' && c.value?.includes('\n')) {
      c.value.split(/\r?\n/).forEach((part, i) => {
        if (i > 0) out.push({ type: 'break' });
        if (part) out.push({ type: 'text', value: part });
      });
    } else {
      splitBreaks(c);
      out.push(c);
    }
  }
  node.children = out;
}

/** splitBreaks as a remark plugin. */
export const remarkLineBreaks = () => (tree: MdNode) => splitBreaks(tree);
