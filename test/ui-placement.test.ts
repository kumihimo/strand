import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'vite';
import { menuTemplate } from '../electron/menu.ts';
import { appMenus } from '../ui/src/lib/menubar.ts';
import { SIDEBAR_VIEWS } from '../ui/src/lib/views.ts';

// The placement guide (design/placement.md in the docs repo), as far as the source shows it. Where the controls are on
// screen is checked by scripts/e2e/placement.ts.

type Node = { type: string; start: number; end: number; [k: string]: unknown };
type Tag = { file: string; name: string; node: Node; props: Map<string, Node | undefined>; parents: Tag[]; src: string };

const UI = fileURLToPath(new URL('../ui/src/', import.meta.url));
const files = readdirSync(UI, { recursive: true, encoding: 'utf8' })
  .map((f) => f.replaceAll(path.sep, '/'))
  .filter((f) => f.endsWith('.tsx') && !f.startsWith('components/ui/'));

const isNode = (v: unknown): v is Node => typeof v === 'object' && v !== null && typeof (v as Node).type === 'string';
const kids = (n: Node): Node[] => Object.values(n).flatMap((v) => (Array.isArray(v) ? v : [v])).filter(isNode);
const nameOf = (n: unknown): string => (isNode(n) ? (n.type === 'JSXIdentifier' ? String(n.name) : '') : '');

/** Every JSX element of a source, with its props and the elements around it. */
function tagsOf(file: string, src: string): Tag[] {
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

const real = files.flatMap((f) => tagsOf(f, readFileSync(path.join(UI, f), 'utf8')));
const where = (t: Tag, what: string) => `${t.file}:${t.src.slice(0, t.node.start).split('\n').length}: ${what}`;
const text = (t: Tag, n: Node | undefined) => (n ? t.src.slice(n.start, n.end) : '');
const prop = (t: Tag, k: string) => text(t, t.props.get(k)).replace(/^["']|["']$/g, '');
const ICON = /^(?:[A-Z]\w*Icon|Icon|Arrow)$/;
const isIcon = (n: Node) => n.type === 'JSXElement' && ICON.test(nameOf((n.openingElement as Node).name));

/** What a button holds, in order: icons, and words. A nested element counts as words unless it is an icon. */
function parts(t: Tag): { icon?: string; words?: string }[] {
  return (t.node.children as Node[]).flatMap((c): { icon?: string; words?: string }[] => {
    if (c.type === 'JSXText') return text(t, c).trim() ? [{ words: text(t, c).trim() }] : [];
    if (c.type === 'JSXExpressionContainer' && (c.expression as Node).type === 'JSXEmptyExpression') return [];
    if (isIcon(c)) return [{ icon: nameOf((c.openingElement as Node).name) }];
    // `open ? <A /> : <B />` with icons on both sides is an icon.
    const x = c.expression as Node | undefined;
    if (x?.type === 'ConditionalExpression' && isIcon(x.consequent as Node) && isIcon(x.alternate as Node)) return [{ icon: 'either' }];
    return [{ words: text(t, c) }];
  });
}
const buttons = (tags: Tag[]) => tags.filter((t) => t.name === 'Button');
const isMenuTrigger = (t: Tag) => ['DropdownMenuTrigger', 'PopoverTrigger'].includes(t.parents.at(-1)?.name ?? '');
const inDialog = (t: Tag) => t.parents.some((p) => ['DialogContent', 'SheetContent'].includes(p.name));

/** Each rule takes the elements and names the ones that break it. */
const RULES: Record<string, (tags: Tag[]) => string[]> = {
  'a button with only an icon is an IconButton, which has a name and a tooltip': (tags) => [
    ...buttons(tags)
      .filter((t) => t.file !== 'components/IconButton.tsx')
      .filter((t) => /icon/.test(prop(t, 'size')) || !parts(t).some((p) => p.words))
      .map((t) => where(t, 'use IconButton')),
    ...tags.filter((t) => t.name === 'IconButton' && !/[A-Za-z]/.test(prop(t, 'label'))).map((t) => where(t, 'no label')),
  ],
  'a hint on a button is the tooltip, not a title': (tags) => tags.filter((t) => /^(?:Icon)?Button$/.test(t.name) && t.props.has('title')).map((t) => where(t, 'title')),
  'an icon in a button is an icon, not a character': (tags) =>
    buttons(tags)
      .filter((t) => (t.node.children as Node[]).some((c) => c.type !== 'JSXElement' && /[\u2039\u203a\u2190-\u21ff\u00d7\u2715\u2795]|^\s*\+ /.test(text(t, c))))
      .map((t) => where(t, 'a character')),
  'an icon is before the label; only the chevron of a menu and the arrow of a sorted heading are after it': (tags) =>
    buttons(tags).flatMap((t) => {
      const p = parts(t);
      const last = p.at(-1)?.icon;
      const bad: string[] = [];
      if (isMenuTrigger(t) && last !== 'ChevronDownIcon') bad.push(where(t, 'opens a menu and does not end with ChevronDownIcon'));
      const firstWords = p.findIndex((x) => x.words);
      p.forEach((x, i) => {
        if (!x.icon || firstWords < 0) return;
        const mark = i === p.length - 1 && (isMenuTrigger(t) || t.file === 'components/DataTable.tsx');
        if (i > firstWords && !mark) bad.push(where(t, `${x.icon} after the label`));
      });
      return bad;
    }),
  'a button is default size or xs': (tags) => buttons(tags).filter((t) => t.file !== 'components/IconButton.tsx' && !['', 'xs'].includes(prop(t, 'size'))).map((t) => where(t, prop(t, 'size'))),
  'a pressed button does not look like the primary action': (tags) => buttons(tags).filter((t) => t.props.has('aria-pressed') && !/outline/.test(prop(t, 'variant')) || (t.props.has('aria-pressed') && /'default'/.test(prop(t, 'variant')))).map((t) => where(t, 'pressed')),
  'Cancel in a dialog or a sheet is first in its DialogFooter, and the primary action is last': (tags) => [
    ...buttons(tags).filter((t) => inDialog(t) && parts(t).some((p) => p.words === 'Cancel') && !t.parents.some((p) => p.name === 'DialogFooter')).map((t) => where(t, 'Cancel outside a DialogFooter')),
    ...tags.filter((t) => t.name === 'DialogFooter').flatMap((f) => {
      const row = buttons(tags).filter((b) => b.parents.at(-1) === f);
      const looks = row.map((b) => prop(b, 'variant') || 'default');
      const ok = parts(row[0]!)[0]?.words === 'Cancel' && looks.slice(0, -1).every((v) => v === 'outline') && ['default', 'destructive'].includes(looks.at(-1)!);
      return ok ? [] : [where(f, `the footer reads ${looks.join(', ')}`)];
    }),
  ],
  'in the page the primary action is first, and there is one': (tags) =>
    tags.filter((t) => !['DialogFooter'].includes(t.name)).flatMap((t) => {
      const looks = buttons(tags).filter((b) => b.parents.at(-1) === t).map((b) => prop(b, 'variant') || 'default');
      return looks.slice(1).includes('default') && looks[0] !== 'default' || looks.filter((v) => v === 'default').length > 1 ? [where(t, `the buttons read ${looks.join(', ')}`)] : [];
    }),
  'the X closes, and only that; everything that closes a pane has it': (tags) => [
    ...tags.filter((t) => t.name === 'XIcon').map((t) => where(t, 'XIcon outside an IconButton')),
    ...tags.filter((t) => t.name === 'IconButton' && (prop(t, 'icon') === '{XIcon}') !== /^\{?[`'"]?Close/.test(prop(t, 'label'))).map((t) => where(t, prop(t, 'label'))),
  ],
  'outside a dialog a button that adds something has the plus, and only such a button': (tags) =>
    buttons(tags).filter((t) => !inDialog(t)).flatMap((t) => {
      const words = parts(t).map((p) => p.words ?? '').join(' ');
      const adds = /^(?:New|Add|Create) |['"](?:New|Add|Create) /.test(words.trim());
      const plus = parts(t).some((p) => p.icon === 'PlusIcon');
      return adds === plus ? [] : [where(t, words.trim())];
    }),
};

for (const [rule, broken] of Object.entries(RULES)) test(rule, () => assert.deepEqual(broken(real), []));

/** One source per rule that breaks it, so a rule that sees nothing is found out. */
const BREAKS: Record<string, string[]> = {
  'a button with only an icon is an IconButton, which has a name and a tooltip': ['<Button size="icon-sm">x</Button>', '<Button aria-label="Bin"><BinIcon /></Button>', '<Button>{on ? <AIcon /> : <BIcon />}</Button>', '<IconButton icon={BinIcon} label="" />'],
  'a hint on a button is the tooltip, not a title': ['<Button title="More">Go</Button>'],
  'an icon in a button is an icon, not a character': ['<Button>+ New bead</Button>', "<Button>{up ? '↑ Asc' : '↓ Desc'}</Button>", '<Button>›</Button>'],
  'an icon is before the label; only the chevron of a menu and the arrow of a sorted heading are after it': ['<Button>Chat <ChatIcon /></Button>', '<PopoverTrigger><Button>Filters</Button></PopoverTrigger>'],
  'a button is default size or xs': ['<Button size="sm">Go</Button>'],
  'a pressed button does not look like the primary action': ["<Button aria-pressed={on} variant={on ? 'default' : 'outline'}>Go</Button>", '<Button aria-pressed={on}>Go</Button>'],
  'Cancel in a dialog or a sheet is first in its DialogFooter, and the primary action is last': [
    '<DialogContent><div><Button variant="outline">Cancel</Button></div></DialogContent>',
    '<DialogFooter><Button>Save</Button><Button variant="outline">Cancel</Button></DialogFooter>',
    '<DialogFooter><Button variant="outline">Cancel</Button><Button>Save</Button><Button>Go</Button></DialogFooter>',
  ],
  'in the page the primary action is first, and there is one': ['<div><Button variant="outline">Cancel</Button><Button>Save</Button></div>', '<div><Button>Go</Button><Button>Save</Button></div>'],
  'the X closes, and only that; everything that closes a pane has it': ['<IconButton icon={XIcon} label="Remove" />', '<IconButton icon={BinIcon} label="Close the pane" />', '<Button><XIcon /> Close</Button>'],
  'outside a dialog a button that adds something has the plus, and only such a button': ['<Button>Add beads</Button>', '<Button><PlusIcon /> Refresh</Button>'],
};

test('each rule finds a new offender', () => {
  assert.deepEqual(Object.keys(BREAKS), Object.keys(RULES));
  for (const [rule, sources] of Object.entries(BREAKS)) {
    for (const s of sources) assert.notDeepEqual(RULES[rule]!(tagsOf('views/New.tsx', `const x = ${s};`)), [], `${rule}: ${s}`);
  }
});

/**
 * Each use of a lucide icon with the words it stands by: the control or element that holds it, or the property, the
 * variable or the choice that names it.
 */
function iconUses(file: string, src: string): { icon: string; by: string; at: string }[] {
  const icons = new Set([...src.matchAll(/import \{([^}]*)\} from 'lucide-react'/g)].flatMap((m) => m[1]!.split(',').map((x) => x.trim()).filter((x) => x && !x.startsWith('type '))));
  const out: { icon: string; by: string; at: string }[] = [];
  const walk = (n: Node, up: Node[]) => {
    if (n.type === 'ImportDeclaration' || n.type === 'JSXClosingElement') return;
    if ((n.type === 'Identifier' || n.type === 'JSXIdentifier') && icons.has(String(n.name))) {
      // An icon element stands by what is around it; `icon={X}` by the element that takes it.
      const own = up.at(-1)?.type === 'JSXOpeningElement' ? up.at(-2) : undefined;
      const near = up.filter((x) => x !== own && ['Property', 'VariableDeclarator', 'LogicalExpression', 'JSXElement'].includes(x.type));
      // A button that opens something counts with the trigger around it.
      const outer = near.at(-2);
      const by = outer?.type === 'JSXElement' && /Trigger$/.test(nameOf((outer.openingElement as Node).name)) ? outer : near.at(-1);
      out.push({ icon: String(n.name), by: by ? src.slice(by.start, by.end).replaceAll(/\s+/g, ' ') : '', at: `${file}:${src.slice(0, n.start).split('\n').length}` });
    }
    for (const k of kids(n)) walk(k, [...up, n]);
  };
  walk(parseSync(file, src).program as unknown as Node, []);
  return out;
}

/** What each icon says, and the words it must stand by. A new icon, or a new meaning for an old one, is a decision: it is made here and in the guide. */
const MEANING: Record<string, [says: string, by: RegExp]> = {
  ArrowDownIcon: ['down, or sorted descending', /label=\{`Move \$\{c\.id\} down`\}|^Arrow = .*dir ===/],
  ArrowRightIcon: ['blocks', /=== 'blocks' &&/],
  ArrowUpIcon: ['up, or sorted ascending', /label=\{`Move \$\{c\.id\} up`\}|^Arrow = .*dir ===/],
  ChevronDownIcon: ['opens a menu, or is open', /^<(?:DropdownMenu|Popover)Trigger|aria-expanded/],
  ChevronRightIcon: ['is folded', /^<CollapsibleTrigger|aria-expanded/],
  FlagIcon: ['milestone', /milestone|data-lane|\{[mx]\.title\}/i],
  LayersIcon: ['epics', /^epics:/],
  LockIcon: ['blocked by', /=== 'blockedBy' &&/],
  MessageSquareIcon: ['manager chat', />\s*(?:Chat|<span>Workspace chat<\/span>)/],
  PanelLeftCloseIcon: ['collapse the sidebar', /^Icon = pinned \? PanelLeftCloseIcon/],
  PanelLeftOpenIcon: ['expand the sidebar', /^Icon = pinned \? PanelLeftCloseIcon : PanelLeftOpenIcon/],
  PlusIcon: ['add', /New bead|Create milestone|Add (?:beads|comment)/],
  SettingsIcon: ['settings', /^settings:/],
  SquareKanbanIcon: ['board', /^board:/],
  XIcon: ['close', /label="Close /],
};

const strays = (u: { icon: string; by: string }) => !MEANING[u.icon]?.[1].test(u.by);

test('each icon stands by the words of its one meaning', () => {
  const uses = files.flatMap((f) => iconUses(f, readFileSync(path.join(UI, f), 'utf8')));
  assert.deepEqual([...new Set(uses.map((u) => u.icon))].sort(), Object.keys(MEANING).sort());
  assert.deepEqual(uses.filter(strays).map((u) => `${u.at}: ${u.icon} does not say "${MEANING[u.icon]![0]}" by ${u.by}`), []);
  assert.equal(new Set(Object.values(MEANING).map(([says]) => says)).size, Object.keys(MEANING).length);
});

test('an icon that says something else is found out', () => {
  for (const [icon, jsx] of [
    ['FlagIcon', '<Button><FlagIcon /> Report</Button>'],
    ['PlusIcon', '<Button><PlusIcon /> Expand</Button>'],
    ['MessageSquareIcon', '<Button><MessageSquareIcon /> Comment</Button>'],
    ['ChevronDownIcon', '<Button>More <ChevronDownIcon /></Button>'],
    ['LockIcon', "<p>{secret && <LockIcon />} Private</p>"],
    ['ArrowUpIcon', '<IconButton icon={ArrowUpIcon} label="Upload" />'],
  ] as const) {
    const uses = iconUses('views/New.tsx', `import { ${icon} } from 'lucide-react';\nconst x = ${jsx};`);
    assert.deepEqual([uses.length, uses.every(strays)], [1, true], jsx);
  }
});

test('the Go menu lists every view of the sidebar in its order, on 1 to n, in the page and on macOS', () => {
  const want = SIDEBAR_VIEWS.filter((v) => v.place === 'top').map((v, i) => [`go:${v.view}`, i + 1]);
  const page = appMenus({ platform: 'win32', desktop: true, devBuild: false, updateReady: false }).find((m) => m.id === 'go')!.items;
  assert.deepEqual(page.flatMap((e) => (e !== 'separator' && 'action' in e && e.action.startsWith('go:') ? [[e.action, Number(e.shortcut?.replace('Ctrl+', ''))]] : [])), want);
  const mac = menuTemplate({ packaged: true, updateReady: false }).find((m) => m.label === 'Go')!.submenu!;
  assert.deepEqual(mac.flatMap((i) => (i.command?.startsWith('go:') ? [[i.command, Number(i.accelerator?.replace('Cmd+', ''))]] : [])), want);
});
