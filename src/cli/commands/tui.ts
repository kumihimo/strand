import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runTui } from '../../tui/app.ts';
import { terminalProblem } from '../../tui/screen.ts';
import { buildCtx, type Ctx } from '../ctx.ts';
import { launchInteractive } from '../launch.ts';

/** The terminal is checked before the config is read: `strand tui | cat` gives one line and nothing else. */
export const needsCtx = false;

const STRAND = fileURLToPath(new URL('../strand.ts', import.meta.url));

/**
 * `strand tui`: the cockpit's views and actions as text, for a terminal with no desktop, such as SSH. It has no server:
 * the read model and the core functions run in this process. Starting a session runs `strand work` in this terminal.
 */
export async function main(args: string[], io: Pick<Ctx, 'out' | 'err'>): Promise<number> {
  parseArgs({ args, options: {} });
  const problem = terminalProblem(process, process.env);
  if (problem) throw new Error(problem);
  const env = process.env;
  const early: string[] = [];
  // A config that cannot be read is one plain line, not a full screen.
  const ctx = buildCtx(env, { err: (l) => void early.push(l) });
  const code = await runTui({
    env,
    source: async (err) => {
      early.forEach(err);
      const { createSource } = await import('../../tui/source.ts');
      return createSource({ ...ctx, out: () => {}, err });
    },
    // The command the desktop app's terminals run, in this one. The Node running this command runs it.
    handOver: (h) => launchInteractive(process.execPath, [STRAND, ...h.args], process.cwd(), env),
  });
  // A read under way (bd, gh) must not hold the shell: nothing is left to write.
  process.exit(code);
}
