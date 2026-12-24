// The texts a person reads, taken from the source, for the test that checks how they are written (design/wording.md in
// the docs repo). Line ends do not matter: every text is read with its white space folded.
import { parseSync } from 'vite';
import { isNode, kids, nameOf, type Node } from './jsx.ts';

/**
 * One text. `starts`: it is the start of what is read, so it needs a capital. `help`: it explains a control or a page.
 * What is worked out at run time stands in it as `{}`.
 */
export type Text = { at: string; text: string; starts: boolean; help: boolean };

/** Props that hold a text. */
const PROPS = /^(label|title|aria-label|placeholder|alt|hint|line|text|heading|reason|description|busy)$/;
/** Keys of a table or an answer that hold a text. */
const KEYS = /^(label|title|text|message|detail|reason|error|help|line|sub|note|after|warning|yes|says|hint|placeholder|heading|description|busy|body|buttons)$/;
/** What is called with a message for a person. */
const SAYS = /^(\w*Error|no|refuse|wrong|fail|say|none|sentence|dim|setNotice|ctx\.out|ctx\.err)$/;
/** The look of a piece of text in the text UI: `['Needs you', 'warn']`. */
const STYLE = /^(accent|bad|bold|dim|good|head|mark|warn)$/;
const HELP_TAG = /^(\w*Description)$/;
const HELP_KEY = /^(line|help|sub|after)$/;
/** Inside a sentence these go on with it. */
const INLINE = new Set(['span', 'strong', 'b', 'em', 'code', 'a', 'Kbd', 'bdi', 'Button']);

/** Class names, not a text: small letters and signs only, and mostly words with a dash or a bracket. */
const classes = (s: string): boolean => {
  const all = s.split(' ');
  return !/\p{Lu}|[.,;?] |'/u.test(s.replace(/\[[^\]]*\]/g, '')) && all.filter((w) => /[a-z\]]-|\[|:/.test(w)).length * 2 >= all.length;
};
/** `gone ? 'not-found' : 'refused'`: a code, not a message. */
const codes = (n: Node): boolean => [n.consequent, n.alternate].every((v) => (v as Node).type === 'Literal' && /^[a-z-]+$/.test(String((v as Node).value)));
const fold = (s: string): string => s.replace(/\s+/g, ' ').trim();
const calleeOf = (n: Node): string => {
  const c = n.callee as Node;
  if (c.type === 'MemberExpression') return `${String((c.object as Node).name)}.${String((c.property as Node).name)}`;
  return c.type === 'Identifier' ? String(c.name) : '';
};
const keyOf = (n: Node): string => {
  const k = n.key as Node;
  return k.type === 'Identifier' ? String(k.name) : k.type === 'Literal' ? String(k.value) : '';
};

/** Every text in a source. */
export function textsOf(file: string, src: string): Text[] {
  const { program, errors } = parseSync(file, src);
  if (errors.length) throw new Error(`${file}: ${errors[0]!.message}`);
  const out: Text[] = [];
  const add = (n: Node, raw: string, starts: boolean, help: boolean) => {
    const text = fold(raw);
    if (/\p{L}{2}/u.test(text.replaceAll('{}', '')) && !classes(text)) out.push({ at: `${file}:${src.slice(0, n.start).split('\n').length}`, text, starts, help });
  };
  /** `said`: this value is read by a person as it stands. */
  const walk = (n: Node, said: boolean, help: boolean) => {
    if (/^(Import|ExportAll)/.test(n.type) || /^TS(?!As|NonNull|Satisfies)/.test(n.type)) return;
    if (n.type === 'Literal') {
      if (typeof n.value === 'string' && (said || /\S \S/.test(n.value))) add(n, n.value, said, help);
      return;
    }
    if (n.type === 'TemplateLiteral') {
      const parts = (n.quasis as { value: { cooked: string } }[]).map((q) => q.value.cooked);
      add(n, parts.join('{}'), said && parts[0]!.trim() !== '', help);
      for (const e of n.expressions as Node[]) walk(e, false, help);
      return;
    }
    if (n.type === 'ConditionalExpression') return void [walk(n.test as Node, false, false), walk(n.consequent as Node, said, help), walk(n.alternate as Node, said, help)];
    if (n.type === 'LogicalExpression') return void [walk(n.left as Node, said && n.operator !== '&&', help), walk(n.right as Node, said, help)];
    if (n.type === 'BinaryExpression') return void [walk(n.left as Node, said && n.operator === '+', help), walk(n.right as Node, false, help)];
    if (n.type === 'JSXAttribute') {
      const name = nameOf(n.name);
      const is = PROPS.test(name);
      if (!is && /^(className|style|id|key|role|type|variant|size|value|name|d|viewBox|side|align)$/.test(name)) return;
      if (isNode(n.value)) walk(n.value, is, help || name === 'line');
      return;
    }
    if (n.type === 'JSXExpressionContainer') return walk(n.expression as Node, said, help);
    if (n.type === 'JSXElement') {
      const open = n.openingElement as Node;
      const tag = nameOf(open.name);
      const cls = (open.attributes as Node[]).find((a) => a.type === 'JSXAttribute' && nameOf(a.name) === 'className');
      const explains = help || HELP_TAG.test(tag) || (tag === 'p' && cls !== undefined && src.slice(cls.start, cls.end).includes('text-muted-foreground'));
      for (const a of open.attributes as Node[]) walk(a, false, help);
      let first = !INLINE.has(tag) || said;
      for (const c of n.children as Node[]) {
        if (c.type === 'JSXText') {
          const text = fold(String(c.value));
          if (text === '') continue;
          add(c, text, first && /^\p{L}/u.test(text), explains);
        } else walk(c, first && c.type !== 'JSXElement', explains);
        first = first && c.type === 'JSXElement' && !INLINE.has(nameOf((c.openingElement as Node).name));
      }
      return;
    }
    if (n.type === 'Property') {
      const key = keyOf(n);
      return walk(n.value as Node, KEYS.test(key), help || HELP_KEY.test(key));
    }
    if (n.type === 'VariableDeclarator' && (n.id as Node).name === 'HELP') return walk(n.init as Node, true, true);
    // A message by name, or what a function says: only a text with a space in it, since one word is as often a code.
    const value = n.type === 'VariableDeclarator' && /^[A-Z][A-Z_]+$/.test(String((n.id as Node).name)) ? n.init : n.type === 'ReturnStatement' ? n.argument : n.type === 'ArrowFunctionExpression' ? n.body : undefined;
    if (isNode(value) && value.type !== 'BlockStatement') {
      for (const k of kids(n)) if (k !== value) walk(k, false, false);
      const parts = value.type === 'ConditionalExpression' ? [value.test, value.consequent, value.alternate] : [value];
      for (const v of parts as Node[]) walk(v, (v.type === 'Literal' && /^\S+ \S/.test(String(v.value))) || (v.type === 'TemplateLiteral' && /^\S+ \S/.test((v.quasis as { value: { cooked: string } }[])[0]!.value.cooked)), help);
      return;
    }
    if (n.type === 'ObjectExpression') {
      // A table under such a key, as the reasons by kind. What sorts it in there is code.
      for (const p of n.properties as Node[]) p.type === 'Property' && said ? walk(p.value as Node, !/^(type|kind|stage)$/.test(keyOf(p)), help) : walk(p, false, help);
      return;
    }
    if (n.type === 'ArrayExpression') {
      const all = (n.elements as (Node | null)[]).filter((e) => e !== null);
      const styled = all.length === 2 && all[1]!.type === 'Literal' && STYLE.test(String(all[1]!.value));
      return all.forEach((e, i) => walk(e, said || (styled && i === 0), help));
    }
    if (n.type === 'NewExpression' || n.type === 'CallExpression') {
      if (SAYS.test(calleeOf(n))) {
        // One word in lower case is a code beside the message: ActionError('refused', ...), say(s, text, 'warn').
        for (const a of n.arguments as Node[]) if (!(a.type === 'Literal' && /^[a-z-]+$/.test(String(a.value)))) walk(a, a.type !== 'ConditionalExpression' || !codes(a), help);
        return;
      }
      for (const k of kids(n)) walk(k, false, false);
      return;
    }
    if (n.type === 'TSAsExpression' || n.type === 'TSSatisfiesExpression' || n.type === 'TSNonNullExpression') return walk(n.expression as Node, said, help);
    for (const k of kids(n)) walk(k, false, n.type.startsWith('JSX') || /Function|Return|Block|Array/.test(n.type) ? help : false);
  };
  walk(program as unknown as Node, false, false);
  return out;
}

/** How many words a text has. What is worked out at run time counts as none. */
export const words = (s: string): number => s.replaceAll('{}', ' ').split(/\s+/).filter((w) => /\p{L}/u.test(w)).length;
