/**
 * The shadcn components in ui/src/components/ui/ against the CLI's own output, and the way to add one. Needs the network.
 *
 *   node scripts/shadcn.ts                 compare every component with a fresh copy
 *   node scripts/shadcn.ts add kbd item    add these, with their imports fitted to this repo
 *
 * The CLI (the pinned `shadcn`) runs in a temp folder with a copy of our ui/components.json and theme, so it can touch
 * nothing here. Its aliases (`@/`) become relative imports with their extension (AGENTS.md), and nothing else changes.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/core/exec.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SRC = path.join(ROOT, 'ui', 'src');
const OURS = path.join(SRC, 'components', 'ui');

const read = (file: string) => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const fitted = (source: string) => source.replace(/"@\/components\/ui\/([\w-]+)"/g, '"./$1.tsx"').replace(/"@\/hooks\/([\w-]+)"/g, '"../../hooks/$1.ts"');

/** The source in short pieces without its layout, which the CLI does not write the same way each time. */
const pieces = (source: string) =>
  source
    .replace(/^"use client"$|^import \* as React from "react"$/gm, '')
    .replace(/\s+/g, ' ')
    .replace(/ (?=\/?>)|(?<=\() |,? (?=\))/g, '')
    .split(/(?<=[,;{}>]) ?/)
    .map((l) => l.trim().replace(/,$/, ''))
    .filter(Boolean);

const args = process.argv.slice(2);
const adding = args[0] === 'add' ? args.slice(1) : undefined;
if ((adding && !adding.length) || (!adding && args.length)) throw new Error('usage: node scripts/shadcn.ts [add <component>...]');
const names = adding ?? readdirSync(OURS).map((f) => path.basename(f, '.tsx'));

const box = mkdtempSync(path.join(os.tmpdir(), 'strand-shadcn-'));
try {
  mkdirSync(path.join(box, 'src'));
  writeFileSync(path.join(box, 'components.json'), read(path.join(ROOT, 'ui', 'components.json')));
  writeFileSync(path.join(box, 'src', 'index.css'), read(path.join(SRC, 'index.css')));
  writeFileSync(path.join(box, 'vite.config.ts'), '');
  writeFileSync(path.join(box, 'package.json'), '{"private":true,"type":"module"}');
  writeFileSync(path.join(box, 'tsconfig.json'), '{"compilerOptions":{"jsx":"react-jsx","baseUrl":".","paths":{"@/*":["./src/*"]}}}');
  await run(process.execPath, [path.join(ROOT, 'node_modules', 'shadcn', 'dist', 'index.js'), 'add', '--yes', ...names], { cwd: box, timeoutMs: 180_000 });

  const fresh = path.join(box, 'src', 'components', 'ui');
  if (adding) {
    // What a component imports comes with it. One that is here already stays as it is.
    for (const f of readdirSync(fresh)) {
      if (existsSync(path.join(OURS, f))) continue;
      writeFileSync(path.join(OURS, f), fitted(read(path.join(fresh, f))));
      console.log(`added ${f}`);
    }
    const { dependencies = {} } = JSON.parse(read(path.join(box, 'package.json'))) as { dependencies?: Record<string, string> };
    const have = (JSON.parse(read(path.join(ROOT, 'package.json'))) as { dependencies: Record<string, string> }).dependencies;
    for (const d of Object.keys(dependencies)) if (!(d in have)) console.log(`needs the package ${d} (${dependencies[d]})`);
  } else {
    let same = 0;
    for (const f of readdirSync(OURS)) {
      const [ours, theirs] = [pieces(read(path.join(OURS, f))), pieces(fitted(read(path.join(fresh, f))))];
      const out = [...ours.filter((l) => !theirs.includes(l)).map((l) => `  ours   ${l}`), ...theirs.filter((l) => !ours.includes(l)).map((l) => `  fresh  ${l}`)];
      if (out.length) console.log(`${f}\n${out.join('\n')}`);
      else same++;
    }
    console.log(`${same} of ${names.length} components are as the CLI writes them`);
  }
} finally {
  rmSync(box, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
