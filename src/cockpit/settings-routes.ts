import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../cli/ctx.ts';
import { DEFAULT_BRANCHES, addToolDirs, isBranchMode, loadConfig, ConfigFileError } from '../core/config.ts';
import { SettingsError, applyLiveSettings, markWaiting, readSettings, writeSettings, type SettingsView } from '../core/settings.ts';
import { onPath } from '../core/tools.ts';
import { keepModes, probeOffered, type SetupDeps, type SetupInstalls } from './setup-routes.ts';
import { sentence } from '../core/names.ts';

const NO_GITBUTLER = 'GitButler is not installed. Install it under Settings > Tools first.';

/** A config file the server cannot read or parse: the screen shows the reason, and nothing is written over it. */
const isFileProblem = (e: unknown): e is Error => e instanceof ConfigFileError;

/**
 * The Settings screen's routes (ADR 0028), behind the server's Host, Origin and key checks. PUT writes through
 * the core writer, then reloads the values that apply at once into the running config. GitButler is refused while it is
 * not installed (ADR 0056): no bead could make a branch. Setup's routes install it.
 */
export function registerSettingsRoutes(app: FastifyInstance, ctx: Ctx, setup: SetupDeps = {}, installs?: SetupInstalls, onSaved?: () => void): void {
  const opts = { env: ctx.env };
  // Whether a Gitea token is in use, from the client built at start: no keychain read here.
  const view = (v: SettingsView) => ({ ...markWaiting(v, ctx.config), giteaToken: ctx.gitea !== undefined });

  app.get('/api/settings', async (_req, reply) => {
    try {
      return view(readSettings(opts));
    } catch (e) {
      if (isFileProblem(e)) return reply.code(409).send({ error: e.message });
      if (e instanceof Error) return reply.code(409).send({ error: `Strand cannot use a value in the config file. ${sentence(e.message)}` });
      throw e;
    }
  });

  // One save at a time, in the order they came: a save may wait for the beads or a probe, and the last pick has to win.
  let saves: Promise<unknown> = Promise.resolve();
  app.put('/api/settings', async (req, reply) => {
    const before = saves;
    let done!: () => void;
    saves = new Promise<void>((r) => (done = r));
    await before;
    try {
      let patch = req.body as Record<string, unknown>;
      if (patch?.branches === 'gitbutler' && ctx.config.branches !== 'gitbutler') {
        const but = await probeOffered(ctx, setup, 'but');
        if (but?.status === 'missing') throw new SettingsError(NO_GITBUTLER, { branches: NO_GITBUTLER });
        // Its Windows installer leaves it off PATH, where only setup's probe finds it.
        const off = but?.path !== undefined && onPath('but', process.platform, ctx.env) === undefined && !ctx.config.butPath;
        if (off) patch = { butPath: but.path, ...patch };
      }
      const change = isBranchMode(patch?.branches) || patch?.branches === '' || patch?.branches === null;
      if (change && (patch.branches || DEFAULT_BRANCHES) !== ctx.config.branches) await keepModes(ctx);
      const saved = writeSettings(patch, opts);
      if (change) installs?.dropChoice();
      // With another value still to be corrected, the app goes on with what it had.
      if (!saved.fields.some((f) => f.bad)) applyLiveSettings(ctx.config, loadConfig(opts));
      addToolDirs(ctx.env, ctx.config);
      onSaved?.();
      return view(saved);
    } catch (e) {
      if (e instanceof SettingsError) return reply.code(400).send({ error: e.message, fields: e.fields });
      if (isFileProblem(e)) return reply.code(409).send({ error: e.message });
      throw e;
    } finally {
      done();
    }
  });
}
