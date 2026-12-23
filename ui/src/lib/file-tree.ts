import type { DiffFile } from '../../../src/core/diff.ts';
import { fileTags, statusLabel } from './diff.ts';
import { compareText } from './sort.ts';

/* The changed files as a tree of folders. Names come from a repo and can be anything, so nothing here is keyed by one in an object. */

export type FileNode = { kind: 'file'; key: string; name: string; file: DiffFile };
/** `name` is a chain, such as `src/core`, when a folder holds only one other folder. */
export type FolderNode = { kind: 'folder'; key: string; name: string; children: TreeNode[] };
export type TreeNode = FileNode | FolderNode;

/** Folders deeper than this stay in the name of the file: a repo can nest without end, and a page cannot. */
export const MAX_LEVELS = 40;

type Dir = { folders: Map<string, Dir>; files: FileNode[] };
const emptyDir = (): Dir => ({ folders: new Map(), files: [] });

/** Natural order. Names that are equal in it, as `a` and `A`, still have one order. */
const inOrder = (a: string, b: string): number => compareText(a, b) || (a < b ? -1 : a > b ? 1 : 0);

/** Folders first, then files. A deleted file and a folder of the same name are both there. */
export function fileTree(files: readonly DiffFile[]): TreeNode[] {
  const root = emptyDir();
  for (const file of files) {
    const parts = file.path.split('/');
    const depth = Math.min(parts.length - 1, MAX_LEVELS);
    let dir = root;
    for (const part of parts.slice(0, depth)) {
      let next = dir.folders.get(part);
      if (!next) dir.folders.set(part, (next = emptyDir()));
      dir = next;
    }
    dir.files.push({ kind: 'file', key: `file:${file.path}`, name: parts.slice(depth).join('/'), file });
  }
  return nodesOf(root, '');
}

function nodesOf(dir: Dir, path: string): TreeNode[] {
  const folders = [...dir.folders].sort(([a], [b]) => inOrder(a, b)).map(([first, start]): FolderNode => {
    let [name, inner] = [first, start];
    while (inner.files.length === 0 && inner.folders.size === 1) {
      const [next, deeper] = [...inner.folders][0]!;
      name += `/${next}`;
      inner = deeper;
    }
    return { kind: 'folder', key: `folder:${path}${name}`, name, children: nodesOf(inner, `${path}${name}/`) };
  });
  return [...folders, ...dir.files.sort((a, b) => inOrder(a.name, b.name))];
}

/** What a row is called: the status in words, where a renamed file was, and the counts. */
export function nodeLabel(n: TreeNode): string {
  if (n.kind === 'folder') return n.name;
  const f = n.file;
  const status = statusLabel(f) + (f.from === undefined ? '' : ` from ${f.from}`);
  return [n.name, status, ...fileTags(f), ...(f.added === undefined ? [] : [`${f.added} added`, `${f.removed} removed`])].join(', ');
}

/** A row on screen. `open` is there for a folder only. */
export type TreeRow = { key: string; name: string; level: number; parent?: string; open?: boolean };

/** The rows on screen, from the top, with the folders in `closed` folded. */
export function treeRows(nodes: readonly TreeNode[], closed: ReadonlySet<string>, level = 1, parent?: string): TreeRow[] {
  return nodes.flatMap((n) => {
    const row: TreeRow = { key: n.key, name: n.name, level, parent };
    if (n.kind === 'file') return [row];
    const open = !closed.has(n.key);
    return [{ ...row, open }, ...(open ? treeRows(n.children, closed, level + 1, n.key) : [])];
  });
}

/** What a key does on the row `at`: go to a row, or fold or unfold a folder. Undefined when the key is not for the tree. */
export function treeMove(rows: readonly TreeRow[], at: string, key: string): { go: string } | { fold: string } | undefined {
  const i = rows.findIndex((r) => r.key === at);
  const row = rows[i];
  if (!row) return undefined;
  const go = (r: TreeRow | undefined) => (r && r !== row ? { go: r.key } : undefined);
  if (key === 'ArrowDown') return go(rows[i + 1]);
  if (key === 'ArrowUp') return go(rows[i - 1]);
  if (key === 'Home') return go(rows[0]);
  if (key === 'End') return go(rows.at(-1));
  if (key === 'ArrowRight') return row.open === undefined ? undefined : row.open ? go(rows[i + 1]) : { fold: row.key };
  if (key === 'ArrowLeft') return row.open ? { fold: row.key } : go(rows.find((r) => r.key === row.parent));
  // A letter: the next row that starts with it. Space presses the row.
  if ([...key].length !== 1 || key === ' ') return undefined;
  const letter = key.toLowerCase();
  return go([...rows.slice(i + 1), ...rows.slice(0, i)].find((r) => r.name.toLowerCase().startsWith(letter)));
}
