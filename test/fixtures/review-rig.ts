// A bead with a branch in a repo of its own, a stand-in claude, and the review run over them in this process.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Ctx } from '../../src/cli/ctx.ts';
import type { Bead } from '../../src/core/bd.ts';
import type { RunTier } from '../../src/core/review.ts';
import { reviewBead } from '../../src/review/start.ts';
import { baseEnv } from './env.ts';
import { git, gitWorkspace } from './repo.ts';
import { reviewClaude, type Plan } from './review-claude.ts';
import { tmpDir } from './tmp.ts';

export const ID = 'sub-a1';

export const CODE = 'export function last(xs: number[]) {\n  return xs[xs.length];\n}\n';

/** `files` are committed on the branch `ada/work`, pushed when `pr`. */
export function reviewRig(o: { plan?: Plan; files?: Record<string, string | Buffer>; base?: Record<string, string>; bead?: Partial<Bead>; pr?: boolean } = {}) {
  const w = gitWorkspace();
  const commit = (files: Record<string, string | Buffer>, message: string) => {
    for (const [name, data] of Object.entries(files)) {
      mkdirSync(dirname(join(w.repo, name)), { recursive: true });
      writeFileSync(join(w.repo, name), data);
      git(w.repo, 'add', '-f', '--', name);
    }
    git(w.repo, 'commit', '-q', '-m', message);
    return git(w.repo, 'rev-parse', 'HEAD');
  };
  commit({ 'AGENTS.md': 'Rule one: no index past the end.\n', ...o.base }, 'rules');
  git(w.repo, 'push', '-q', 'origin', 'main');
  git(w.repo, 'checkout', '-q', '-b', 'ada/work');
  const head = commit(o.files ?? { 'src/last.ts': CODE }, 'work');
  if (o.pr !== false) git(w.repo, 'push', '-q', 'origin', 'ada/work');
  const config = tmpDir('strand-config-');
  const claude = reviewClaude(tmpDir('strand-claude '), o.plan ?? {});
  const bead: Bead = {
    id: ID, title: 'Last item', status: 'in_progress', priority: 2, issue_type: 'task', dependencies: [],
    labels: ['repo:my app', 'branch:ada/work', ...(o.pr === false ? [] : ['pr:acme/app#7'])],
    description: 'As a user, I want the last item, so that I see it.', acceptance_criteria: '- [ ] The last item is returned (check: npm test)', ...o.bead,
  };
  const wrote: string[] = [];
  const env: NodeJS.ProcessEnv = { ...baseEnv(), STRAND_CONFIG_DIR: config };
  delete env.CLAUDECODE;
  const ctx = {
    config: { workspaceRoot: w.ws, trackerDir: w.tracker, claudePath: claude.path, claudeModel: 'opus', claudeEffort: 'high' },
    beads: {
      show: async () => structuredClone(bead),
      update: async (id: string, f: { addLabels?: string[]; removeLabels?: string[] }) => {
        wrote.push(JSON.stringify([id, f]));
        bead.labels = [...bead.labels.filter((l) => !f.removeLabels?.includes(l)), ...(f.addLabels ?? [])];
      },
    },
    out: () => {},
    err: () => {},
    env,
    cwd: w.ws,
  } as unknown as Ctx;
  const review = (tier: RunTier = 'standard', x: { signal?: AbortSignal; head?: string; onStarted?: () => void; agentMs?: number } = {}) =>
    reviewBead(ctx, ID, { tier, signal: x.signal ?? new AbortController().signal, onStarted: x.onStarted ?? (() => {}), head: x.head, agentMs: x.agentMs });
  return { ...w, head, commit, config, claude, bead, wrote, env, ctx, review };
}

export const finding = (o: object = {}) => ({ severity: 'major', file: 'src/last.ts', line: 2, title: 'Reads past the end', problem: 'xs[xs.length] is always undefined.', ...o });

const url = (p: string) => JSON.stringify(pathToFileURL(resolve(import.meta.dirname, '../..', p)).href);

/** A root whose `strand` is the real review command over a bead that does not come from bd, which CI does not have. Its env is the one it was started with. */
export function rootFor(r: ReturnType<typeof reviewRig>): string {
  const root = tmpDir('strand-root-');
  mkdirSync(join(root, 'src', 'cli'), { recursive: true });
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  writeFileSync(
    join(root, 'src', 'cli', 'strand.ts'),
    `import { runCli } from ${url('src/cli/strand.ts')};
const bead = ${JSON.stringify(r.bead)};
const ctx = { config: ${JSON.stringify(r.ctx.config)}, beads: { show: async () => bead, update: async () => {} }, env: process.env, cwd: process.cwd(), out: (l) => process.stdout.write(l + '\\n'), err: (l) => process.stderr.write(l + '\\n') };
process.exitCode = await runCli(process.argv.slice(2), ctx);
`,
  );
  return root;
}
