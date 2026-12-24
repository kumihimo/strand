import type { FastifyInstance } from 'fastify';
import type { Ctx } from '../cli/ctx.ts';
import { DEFAULT_BRANCHES, addToolDirs, homeDir, loadConfig, toolsDir } from '../core/config.ts';
import { OFFERED_TOOLS, installTool, isOfferedTool, offerFor, type Offer, type OfferedTool } from '../core/offered.ts';
import { SettingsError, applyLiveSettings, writeSettings } from '../core/settings.ts';
import { keepMode } from '../core/worktree.ts';
import { probeTool, probeTools, type ProbeOptions, type ToolState } from '../core/tools.ts';
import { sentence } from '../core/names.ts';

/** How the routes probe and install; tests inject fakes. */
export type SetupDeps = {
  probe?: () => Promise<ToolState[]>;
  install?: (tool: OfferedTool, log: (line: string) => void) => Promise<{ path: string; found?: string }>;
  platform?: NodeJS.Platform;
  arch?: string;
};

export type InstallState = {
  tool: OfferedTool;
  state: 'running' | 'done' | 'failed';
  log: string[];
  error?: string;
  path?: string;
  /** GitButler was picked under Branches and waits for this install: it is saved when the install succeeds (ADR 0056). */
  chosen?: boolean;
};

/** What the screen shows for an offer: everything but the plan, which stays on the server. */
export type OfferView = Omit<Offer, 'plan'> & { available: boolean };

export type SetupView = { tools: ToolState[]; offers: OfferView[]; ready: boolean; install?: InstallState };

/** What the settings routes need of the installs. */
export type SetupInstalls = { /** How branches are made was chosen: no install decides it any more. */ dropChoice: () => void };

const MAX_LOG = 500;
const PATH_KEY: Record<OfferedTool, 'claudePath' | 'butPath' | 'ghPath'> = { claude: 'claudePath', but: 'butPath', gh: 'ghPath' };

const probeOptions = (ctx: Ctx, deps: SetupDeps): ProbeOptions => {
  const platform = deps.platform ?? process.platform;
  const home = homeDir(ctx.env, platform);
  return {
    platform,
    env: ctx.env,
    home,
    toolsDir: toolsDir(platform, ctx.env, home),
    configured: { claude: ctx.config.claudePath, but: ctx.config.butPath, gh: ctx.config.ghPath },
    branches: ctx.config.branches ?? DEFAULT_BRANCHES,
  };
};

/** Before the setting changes: every bead in progress keeps the way it began, also one from before that was written down. */
export async function keepModes(ctx: Ctx): Promise<void> {
  try {
    for (const b of await ctx.beads.listAll()) keepMode(ctx.config, b);
  } catch (e) {
    ctx.err(`strand: could not note how the beads in progress began: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The state of one offered tool as it is now. */
const busyWith = (tool: OfferedTool): string => `${offerFor(tool, process.platform, process.arch).title} is being installed. Wait until it is done.`;

export const probeOffered = async (ctx: Ctx, deps: SetupDeps, tool: OfferedTool): Promise<ToolState | undefined> =>
  deps.probe ? (await deps.probe()).find((t) => t.name === tool) : probeTool(tool, probeOptions(ctx, deps));

/**
 * First-run setup (ADR 0029), behind the server's Host, Origin and key checks. GET /api/setup probes every tool;
 * POST /api/setup/install runs the official plan of one missing offered tool, only with `consent: true` and
 * one at a time. The request names only the tool: nothing else from it reaches a URL, a path or a command line.
 */
export function registerSetupRoutes(app: FastifyInstance, ctx: Ctx, deps: SetupDeps = {}): SetupInstalls {
  const platform = deps.platform ?? process.platform;
  const arch = deps.arch ?? process.arch;
  const home = homeDir(ctx.env, platform);
  const tools = toolsDir(platform, ctx.env, home);
  const probe = deps.probe ?? (() => probeTools(probeOptions(ctx, deps)));
  const install =
    deps.install ?? ((tool: OfferedTool, log: (l: string) => void) => installTool(tool, { platform, arch, env: ctx.env, home, toolsDir: tools, log }));

  const byTool = new Map<OfferedTool, InstallState>();
  let last: InstallState | undefined;
  const running = () => last?.state === 'running';

  const offers = (): OfferView[] =>
    OFFERED_TOOLS.map((t) => {
      const { plan, ...rest } = offerFor(t, platform, arch, ctx.env);
      return { ...rest, available: plan !== undefined };
    });

  /** Save the found path (unless the env sets it) and put its folder on PATH for this process and its terminals. */
  const record = async (st: InstallState, path: string): Promise<void> => {
    if (st.chosen) await keepModes(ctx);
    try {
      // Read after the wait: they may have picked git worktrees meanwhile.
      writeSettings({ [PATH_KEY[st.tool]]: path, ...(st.chosen ? { branches: 'gitbutler' } : {}) }, { env: ctx.env });
      applyLiveSettings(ctx.config, loadConfig({ env: ctx.env }));
    } catch (e) {
      const why = e instanceof SettingsError ? Object.values(e.fields).map(sentence).join(' ') || e.message : (e as Error).message;
      st.log.push(`The path was not saved. ${sentence(why)}`);
      ctx.config[PATH_KEY[st.tool]] = path;
    }
    addToolDirs(ctx.env, ctx.config, platform);
  };

  app.get('/api/setup', async (): Promise<SetupView> => {
    const states = await probe();
    const view: SetupView = { tools: states, offers: offers(), ready: states.every((t) => !t.required || t.status === 'ok') };
    if (last) view.install = last;
    return view;
  });

  app.get('/api/setup/install/:tool', async (req, reply) => {
    const { tool } = req.params as { tool: string };
    const st = isOfferedTool(tool) ? byTool.get(tool) : undefined;
    if (!st) return reply.code(404).send({ error: 'Nothing installs this tool.' });
    return st;
  });

  // GitButler is picked again while its install runs. A pick of git worktrees is a PUT of the settings, which takes it back.
  app.post('/api/setup/install/but/choose', async (_req, reply) => {
    const st = byTool.get('but');
    if (st?.state !== 'running') return reply.code(409).send({ error: 'GitButler is not being installed. Start its install again.' });
    st.chosen = true;
    return st;
  });

  app.post('/api/setup/install', async (req, reply) => {
    const body = req.body as unknown;
    if (typeof body !== 'object' || body === null || Array.isArray(body)) return reply.code(400).send({ error: 'The body must be { tool, consent }.' });
    const { tool, consent, choose } = body as { tool?: unknown; consent?: unknown; choose?: unknown };
    // Never echo the tool: it is whatever the caller sent.
    if (!isOfferedTool(tool)) return reply.code(400).send({ error: `Unknown tool. Setup offers ${OFFERED_TOOLS.join(', ')}.` });
    if (consent !== true) return reply.code(400).send({ error: 'Accept the licence first: tick the box beside it.' });
    if (running()) return reply.code(409).send({ error: busyWith(last!.tool) });
    const offer = offerFor(tool, platform, arch, ctx.env);
    if (!offer.plan) return reply.code(409).send({ error: `There is no official installer of ${offer.title} for this computer. Install it yourself.` });
    const now = await probeOffered(ctx, deps, tool);
    if (running()) return reply.code(409).send({ error: busyWith(last!.tool) });
    if (now && now.status !== 'missing') {
      const v = now.found ? ` (${now.found})` : '';
      const extra = now.status === 'old' ? ` It is older than ${now.min}. ${offer.upgrade}` : '';
      return reply.code(409).send({ error: `${offer.title} is installed already${v}.${extra}` });
    }
    const st: InstallState = { tool, state: 'running', log: [], ...(tool === 'but' && choose === true ? { chosen: true } : {}) };
    const log = (line: string) => {
      st.log.push(line);
      if (st.log.length > MAX_LOG) st.log.splice(0, st.log.length - MAX_LOG);
    };
    byTool.set(tool, st);
    last = st;
    void install(tool, log).then(
      async (r) => {
        st.path = r.path;
        await record(st, r.path);
        st.state = 'done';
      },
      (e: unknown) => {
        st.error = e instanceof Error ? e.message : String(e);
        st.state = 'failed';
      },
    );
    return reply.code(202).send({ install: st });
  });

  return { dropChoice: () => void delete byTool.get('but')?.chosen };
}
