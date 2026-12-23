import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { UI, tagsOf, uiFiles, where, type Node, type Tag } from './fixtures/jsx.ts';

/** Every source file in ui/src outside components/ui (ADR 0026: controls come from shadcn/ui). */
const sources = readdirSync(UI, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f) && !f.startsWith(path.join('components', 'ui')));

/** Lines matching `re`, as `file:line: text`, skipping comment lines. */
function scan(re: RegExp): string[] {
  const found: string[] = [];
  for (const file of sources) {
    readFileSync(path.join(UI, file), 'utf8').split(/\r?\n/).forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (re.test(line)) found.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  return found;
}

/** What a raw element or a role stands in for. */
const INSTEAD: Record<string, string> = {
  button: 'button', input: 'input or checkbox', select: 'native-select', option: 'native-select', optgroup: 'native-select', textarea: 'textarea', label: 'label or field',
  fieldset: 'field', legend: 'field', dialog: 'dialog or alert-dialog', details: 'collapsible', summary: 'collapsible', progress: 'progress', meter: 'progress', hr: 'separator', kbd: 'kbd',
  table: 'table', thead: 'table', tbody: 'table', tfoot: 'table', tr: 'table', th: 'table', td: 'table', caption: 'table',
};
const ROLE_INSTEAD: Record<string, string> = {
  button: 'button', checkbox: 'checkbox', radio: 'toggle-group', radiogroup: 'toggle-group', switch: 'switch', textbox: 'input', combobox: 'native-select', listbox: 'native-select', option: 'native-select',
  searchbox: 'input', spinbutton: 'input', slider: 'slider', scrollbar: 'scroll-area', alert: 'Notice (alert)',
  dialog: 'dialog', alertdialog: 'alert-dialog', tooltip: 'tooltip', menu: 'dropdown-menu', menubar: 'menubar', menuitem: 'dropdown-menu', menuitemcheckbox: 'dropdown-menu', menuitemradio: 'dropdown-menu', tab: 'tabs', tablist: 'tabs', tabpanel: 'tabs',
  progressbar: 'progress', separator: 'separator or resizable', table: 'table', row: 'table', cell: 'table', columnheader: 'table',
};
/** `file: name` and why shadcn's own does not do there. The guide (design/components.md in the docs repo) says more. */
const KEPT: Record<string, string> = {
  'components/PaneEdge.tsx: role=separator': "resizable takes the focus from the terminal, has no Esc, counts in percent and does not size a sheet",
  'components/PaneEdge.tsx: onPointerDown': 'the same edge: this starts the drag',
  'views/Board.tsx: a spread': 'the drop handlers of a column, and nothing else',
  'views/Board.tsx: role=alert': 'a short line in the column of the drop: a box would push the cards down',
};

const PRESSED = ['onClick', 'onPointerDown'];
/** What an expression can come to: its strings, or '?' for a part that is known only when it runs. */
function strings(n: Node): string[] {
  if (n.type === 'JSXExpressionContainer') return strings(n.expression as Node);
  if (n.type === 'Literal') return typeof n.value === 'string' ? [n.value] : [];
  if (n.type === 'ConditionalExpression') return [...strings(n.consequent as Node), ...strings(n.alternate as Node)];
  if (n.type === 'LogicalExpression') return [...(n.operator === '&&' ? [] : strings(n.left as Node)), ...strings(n.right as Node)];
  return n.type === 'Identifier' && n.name === 'undefined' ? [] : ['?'];
}
/**
 * Raw elements, and roles and presses on them, that shadcn has a component for.
 *
 * It reads the source, so it cannot see: a control that is only classes, such as a `div` that looks like a badge or a
 * card; a tag that comes from a function, a prop or another file; keys handled on a raw element (a form has them too);
 * what a package draws. A review of the screen finds those.
 */
const rawTags = (tags: Tag[]) =>
  tags.flatMap((t) => [
    ...(Object.hasOwn(INSTEAD, t.name) ? [{ t, what: `<${t.name}>`, use: INSTEAD[t.name]! }] : []),
    ...(/^[a-z]/.test(t.name) ? onRaw(t) : []),
  ]);
function onRaw(t: Tag): { t: Tag; what: string; use: string }[] {
  const role = t.props.get('role');
  const spread = ((t.node.openingElement as Node).attributes as Node[]).some((a) => a.type === 'JSXSpreadAttribute');
  return [
    ...(role ? strings(role) : []).flatMap((r) => (r === '?' ? [{ t, what: 'a role', use: 'the role itself here, so it can be checked' }] : Object.hasOwn(ROLE_INSTEAD, r) ? [{ t, what: `role=${r}`, use: ROLE_INSTEAD[r]! }] : [])),
    // A link is pressed too, and is not a control of shadcn's.
    ...(t.name === 'a' ? [] : PRESSED.filter((p) => t.props.has(p)).map((p) => ({ t, what: p, use: 'button' }))),
    ...(spread ? [{ t, what: 'a spread', use: 'each prop by its name, so it can be checked' }] : []),
  ];
}
const offenders = (tags: Tag[]) => rawTags(tags).filter(({ t, what }) => !Object.hasOwn(KEPT, `${t.file}: ${what}`)).map(({ t, what, use }) => where(t, `${what}: use ${use}`));

const real = uiFiles.flatMap((f) => tagsOf(f, readFileSync(path.join(UI, f), 'utf8')));

test('AT-3 a control is a shadcn component, not a raw element or a role', () => {
  assert.deepEqual(offenders(real), []);
});

test('AT-3 what is kept by hand is still there', () => {
  const now = new Set(rawTags(real).map(({ t, what }) => `${t.file}: ${what}`));
  assert.deepEqual(Object.keys(KEPT).filter((k) => !now.has(k)), []);
});

test('AT-3 a new offender is found out', () => {
  const found = (jsx: string) => offenders(tagsOf('views/New.tsx', `const x = ${jsx};`)).length;
  for (const tag of Object.keys(INSTEAD)) assert.equal(found(`<div><${tag} /></div>`), 1, tag);
  for (const role of Object.keys(ROLE_INSTEAD)) assert.equal(found(`<div role="${role}" />`), 1, role);
  assert.equal(found("<div role={on ? 'button' : undefined} />"), 1);
  assert.equal(found("<div role={on && 'slider'} />"), 1);
  for (const jsx of ['<div onClick={go} />', '<span onPointerDown={go} />', '<div role={role} />', '<div role={ROLES[k]} />', '<div {...props} />', '<p role="alert" className="border" />']) assert.equal(found(jsx), 1, jsx);
  assert.equal(found('<><a href="#" onClick={go} /><Button onClick={go} {...props} /><Card role={role} /></>'), 0);
  assert.equal(found('<><Button /><Input /><span role="img" /><p role="status" /><Card role="region" /></>'), 0);
});

const OTHER_WAYS: [what: string, re: RegExp, caught: string[]][] = [
  ['ask() from Ask.tsx, not the system\'s own question', /(?<![.\w])(?:(?:window|globalThis|self)(?:\?\.|\.))?(?:confirm|alert|prompt)(?:\?\.)?\(/, ['if (window.confirm(text)) go();', 'globalThis.confirm(text)', 'self.alert(text)', 'prompt(text)']],
  ['JSX, so the rules above see it', /createElement\(/, ["createElement('button')"]],
  ['the tag itself, not a name that holds it', new RegExp(`\\b(?:const|let|var)\\s+[A-Z]\\w*[a-z]\\w*\\b[^=]*=.*['"\`](?:${Object.keys(INSTEAD).join('|')})['"\`]`), ["const Tag = 'button';", "const Comp = asChild ? Slot : 'button';"]],
  ['the component in components/ui, not the package under it', /from ['"](?:radix-ui|@radix-ui\/|react-resizable-panels|sonner)/, ["import { Dialog } from 'radix-ui';"]],
];
for (const [what, re, caught] of OTHER_WAYS) {
  test(`AT-3 use ${what}`, () => {
    for (const c of caught) assert.match(c, re);
    assert.deepEqual(scan(re), []);
  });
}

test('no fixed pixel text sizes outside components/ui', () => {
  assert.deepEqual(scan(/\btext-\[[\d.]+px\]/), []);
});

/**
 * What layout.css may set: box, flex, grid, position, size, spacing, overflow and truncation, plus the desktop title
 * bar's drag region and its no-select, which go together. Colour, border, shadow, outline, type and the rest are
 * Tailwind classes in the markup, from the theme in index.css.
 */
const LAYOUT = new Set([
  'display', 'visibility', 'box-sizing', 'position', 'top', 'right', 'bottom', 'left', 'z-index',
  'width', 'height', 'min-width', 'min-height', 'max-width', 'max-height', 'object-fit',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'flex', 'flex-direction', 'flex-wrap', 'align-items', 'align-content', 'justify-content', 'gap',
  'grid-column', 'grid-template-columns', 'grid-template-rows',
  'overflow', 'overflow-x', 'overflow-y', 'white-space', 'text-overflow', 'writing-mode', 'pointer-events',
  'container-type', 'scrollbar-gutter', 'app-region', '-webkit-app-region', 'user-select', '--header-height',
]);

test('layout.css sets layout properties only', () => {
  const css = readFileSync(path.join(UI, 'layout.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const found: string[] = [];
  for (const block of css.matchAll(/\{([^{}]*)\}/g)) {
    for (const decl of block[1]!.split(';')) {
      const prop = decl.split(':')[0]!.trim();
      if (prop && !LAYOUT.has(prop)) found.push(decl.trim());
    }
  }
  assert.deepEqual(found, []);
});
