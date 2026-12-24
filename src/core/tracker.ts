import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { RunResult } from './exec.ts';
import { runTool } from './vendor.ts';
import { sentence } from './names.ts';

/** The bead types Strand adds to Beads' own. */
export const CUSTOM_TYPES = 'dpia,eula-review,deck,supplier-spec,security-review,rfc,incident,retro,milestone';

/** Runs bd with the tracker's folder and env; the default is the bundled bd, else bd on PATH (ADR 0031). */
export type BdRun = (args: string[], opts: { cwd: string; env: Record<string, string> }) => Promise<RunResult>;

const defaultBd: BdRun = (args, opts) => runTool('bd', args, opts);

/** Add each missing line to a text file, creating it when absent. */
export function ensureLines(file: string, lines: string[]): void {
  const existing = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const have = new Set(existing.split(/\r?\n/));
  const missing = lines.filter((l) => !have.has(l));
  if (missing.length === 0) return;
  const sep = existing === '' || existing.endsWith('\n') ? '' : '\n';
  writeFileSync(file, existing + sep + missing.join('\n') + '\n');
}

/**
 * Make `dir` a Beads tracker: the folder, its .gitignore (`bd init` makes it a git repo), `bd init` when it has
 * no `.beads` yet, then the custom types. Returns whether it ran `bd init`. Throws with bd's message on a failure.
 */
export async function initBeads(dir: string, opts: { prefix?: string; bd?: BdRun } = {}): Promise<boolean> {
  const bd = opts.bd ?? defaultBd;
  const o = { cwd: dir, env: { BD_NON_INTERACTIVE: '1', BEADS_DIR: path.join(dir, '.beads') } };
  mkdirSync(dir, { recursive: true });
  ensureLines(path.join(dir, '.gitignore'), ['artefacts/*/scratch/', '.strand/', '.sdlc/']);
  const fresh = !existsSync(path.join(dir, '.beads'));
  if (fresh) {
    const r = await bd(['init', '--prefix', opts.prefix ?? 'bd'], o);
    if (r.code !== 0) throw new Error(`Beads could not make the tracker. ${sentence((r.stderr || r.stdout).trim())}`);
  }
  const c = await bd(['config', 'set', 'types.custom', CUSTOM_TYPES], o);
  if (c.code !== 0) throw new Error(`Beads could not add Strand's types. ${sentence((c.stderr || c.stdout).trim())}`);
  return fresh;
}
