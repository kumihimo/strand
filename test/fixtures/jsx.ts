// The JSX of the UI, for the tests that check its source.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'vite';

export type Node = { type: string; start: number; end: number; [k: string]: unknown };
export type Tag = { file: string; name: string; node: Node; props: Map<string, Node | undefined>; parents: Tag[]; src: string };

export const UI = fileURLToPath(new URL('../../ui/src/', import.meta.url));
/** Every .tsx file in ui/src outside components/ui, where the shadcn components are. */
export const uiFiles = readdirSync(UI, { recursive: true, encoding: 'utf8' })
  .map((f) => f.replaceAll(path.sep, '/'))
  .filter((f) => f.endsWith('.tsx') && !f.startsWith('components/ui/'));

export const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as Node).type === 'string';
export const kids = (n: Node): Node[] => Object.values(n).flatMap((v) => (Array.isArray(v) ? v : [v])).filter(isNode);
export const nameOf = (n: unknown): string => (isNode(n) ? (n.type === 'JSXIdentifier' ? String(n.name) : '') : '');

/** Every JSX element of a source, with its props and the elements around it. */
export function tagsOf(file: string, src: string): Tag[] {
  const parsed = parseSync(file, src);
  assert.deepEqual(parsed.errors, [], file);
  const out: Tag[] = [];
  const walk = (n: Node, parents: Tag[]) => {
    let next = parents;
    if (n.type === 'JSXElement') {
      const open = n.openingElement as Node;
      const props = new Map((open.attributes as Node[]).filter((a) => a.type === 'JSXAttribute').map((a) => [nameOf(a.name), isNode(a.value) ? a.value : undefined]));
      const tag = { file, name: nameOf(open.name), node: n, props, parents, src };
      out.push(tag);
      next = [...parents, tag];
    }
    for (const k of kids(n)) walk(k, next);
  };
  walk(parsed.program as unknown as Node, []);
  return out;
}

export const where = (t: Tag, what: string) => `${t.file}:${t.src.slice(0, t.node.start).split('\n').length}: ${what}`;
