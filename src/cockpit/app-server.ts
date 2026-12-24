import { existsSync } from 'node:fs';
import type { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import type { Ctx } from '../cli/ctx.ts';
import { repoDirFor } from '../cli/commands/work.ts';
import { appTrackerDir, configPath, homeDir } from '../core/config.ts';
import { saveFirstRun } from '../core/settings.ts';
import { sameFolder } from '../core/folders.ts';
import { queueFile } from '../core/queue-store.ts';
import { loadSnapshot } from '../core/snapshot.ts';
import { initBeads, type BdRun } from '../core/tracker.ts';
import { HostTerminals, type CockpitTerminals } from '../host/client.ts';
import { failDeadHost, pruneOtherCopies, sweepIfDead } from '../host/launch.ts';
import { oneLine } from '../host/terminal-api.ts';
import { ReviewRuns } from '../review/runs.ts';
import { sweepReviews } from '../review/start.ts';
import { Model } from './model.ts';
import { NewsWatch } from './news-watch.ts';
import { NoticeWatch, type Desktop } from './notice-watch.ts';
import { WorkQueue } from './queue-runner.ts';
import { createServer, DEFAULT_UI_DIR, REPO_ROOT, uiNotBuiltHint } from './server.ts';

/**
 * The cockpit server as the desktop app runs it, inside Electron's main process (RFC 0005 section 5, ADR 0036).
 * No `electron` import, so the tests start it exactly as main does. Terminals run in the session host, which
 * outlives this server: closing it ends no session.
 */

export type AppServerOptions = {
  ctx: Ctx;
  /** The per-launch key. Main makes it and keeps it in memory; it is never written anywhere. */
  token: string;
  /** 0 for any free port (see {@link appServerPort}). */
  port: number;
  uiDir?: string;
  /** The folder whose `src/cli/strand.ts` the session host runs; defaults to this checkout. */
  hostRoot?: string;
  /** The Node that runs the session host; defaults as `ensureHost` does. Inside Electron, a dev run must name one. */
  hostNode?: string;
  /** The session host's environment; defaults to `ctx.env`. */
  hostEnv?: NodeJS.ProcessEnv;
  /** Runs bd to create a fresh install's tracker; defaults to the bundled bd. */
  bd?: BdRun;
  /** How long a close waits for requests to finish; defaults to {@link CLOSE_MS}. */
  closeMs?: number;
  /** The desktop the notifications go to (ADR 0059). Without one nothing is looked for. */
  desktop?: Desktop;
  /** The settings were saved and what applies at once is in `ctx.config`. */
  onSettings?: () => void;
};

/** How long a close waits for the requests it finds. Then it cuts them off, so an app that quits always ends. */
const CLOSE_MS = 5_000;

export type AppServer = { port: number; close: () => Promise<void> };

/** The port the app listens on: `STRAND_COCKPIT_PORT` (development, Playwright), else 0 for any free port. */
export function appServerPort(env: NodeJS.ProcessEnv): number {
  const raw = env.STRAND_COCKPIT_PORT;
  if (raw === undefined) return 0;
  const port = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(port >= 0 && port <= 65535)) throw new Error(`STRAND_COCKPIT_PORT must be a port from 0 to 65535, not ${JSON.stringify(raw)}`);
  return port;
}

/**
 * The work queue (ADR 0023): queued Backlog beads start in Specify terminals while fewer than `wip.build` beads
 * are in progress. It runs only while this server runs.
 */
export function cockpitQueue(ctx: Ctx, terminals: CockpitTerminals, model: Pick<Model, 'invalidate'>): WorkQueue {
  const queue = new WorkQueue({
    file: queueFile(ctx.env, process.platform, homeDir(ctx.env)),
    limit: () => ctx.config.wip.build,
    beads: async () => (await loadSnapshot(ctx.beads)).beads,
    cwdFor: (b) => repoDirFor(ctx.config.workspaceRoot, b),
    terminals,
    comment: (id, text) => ctx.beads.comment(id, text),
    onChange: () => model.invalidate(),
    warn: ctx.err,
  });
  // A session that ends in the host may free a slot: tick now, not on the next 15 s tick.
  terminals.onSessionEnded?.(() => queue.wake());
  return queue;
}

/**
 * A fresh install's tracker (the default beside the config, ADR 0031's bundled bd) is created when it has no
 * `.beads`. A tracker the engineer named is never created here: a missing one is reported, as setup does without
 * --init-tracker. A failure is reported and the server starts anyway.
 */
async function ensureAppTracker(ctx: Ctx, bd: BdRun | undefined): Promise<void> {
  const dir = ctx.config.trackerDir;
  if (existsSync(join(dir, '.beads'))) return;
  if (!sameFolder(dir, appTrackerDir(process.platform, ctx.env, homeDir(ctx.env)))) {
    ctx.err(`strand: the tracker ${dir} has no .beads folder. Check trackerDir or workspaceRoot in Settings.`);
    return;
  }
  try {
    if (await initBeads(dir, { bd })) ctx.err(`strand: created a new tracker at ${dir}`);
  } catch (e) {
    ctx.err(`strand: could not create the tracker at ${dir}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Someone new works in git worktrees, and that is saved before the tracker is made: a tracker without a config file is
 * what a user from before that default looks like (ADR 0056). When it cannot be saved the app still starts, but makes no
 * tracker: the hooks and the CLI would take this person for such a user. Returns whether the tracker may be made.
 */
function settleBranches(ctx: Ctx): boolean {
  try {
    saveFirstRun({ env: ctx.env });
    return true;
  } catch (e) {
    ctx.err(`strand: could not save the config, so no tracker was made: ${oneLine(e)}. Make the config folder writable, then start Strand again.`);
    return false;
  }
}

/** Start the server on 127.0.0.1 and return its port and a close that frees the port and ends no session. */
export async function startAppServer(o: AppServerOptions): Promise<AppServer> {
  const { ctx } = o;
  if (settleBranches(ctx)) await ensureAppTracker(ctx, o.bd);
  const env = ctx.env;
  const hostEnv = o.hostEnv ?? env;
  const configDir = dirname(configPath(process.platform, env, homeDir(env)));
  // A host that died hard leaves sessions live in the index: settle them. Never fatal.
  try {
    await sweepIfDead(configDir, hostEnv);
  } catch (e) {
    ctx.err(`strand: could not settle a stopped session host: ${oneLine(e)}`);
  }
  const hostRoot = o.hostRoot ?? REPO_ROOT;
  // After an update, the old version's host copy goes once no host runs from it (ADR 0037).
  pruneOtherCopies({ configDir, root: hostRoot, env: hostEnv });
  const terminals = new HostTerminals({ configDir, root: hostRoot, env: hostEnv, node: o.hostNode });
  const model = new Model(ctx);
  const queue = cockpitQueue(ctx, terminals, model);
  const news = new NewsWatch({ config: ctx.config, pulls: () => model.pulls(), answers: model.answers, terminals, onChange: () => model.readNews(), warn: ctx.err });
  model.newsWithPrompt = (id) => news.withPrompt(id);
  const notices = o.desktop && new NoticeWatch({ ...o.desktop, config: ctx.config, snapshot: () => model.forNotices(), settleHost: () => failDeadHost(configDir, hostEnv), warn: ctx.err });
  const runs = new ReviewRuns({ root: hostRoot, node: o.hostNode, env: hostEnv });
  // What a review left when the app was killed: its agents and its folder. Every start does the same first.
  void sweepReviews(ctx.config.trackerDir, env, ctx.err).catch((e) => ctx.err(`strand: could not clear a stopped review: ${oneLine(e)}`));
  const allowedHosts: string[] = [];
  const busy = new Set<unknown>();
  const app = await createServer({ ctx, token: o.token, uiDir: o.uiDir, allowedHosts, model, terminals, queue, busy, reviews: { runs, pullHead: (id) => model.pullHead(id) }, onSettings: o.onSettings });
  // For close: every connection, and every request that is still on its way in or out.
  const sockets = new Set<Socket>();
  let open = 0;
  app.server.on('connection', (s: Socket) => {
    sockets.add(s);
    s.once('close', () => sockets.delete(s));
  });
  app.server.on('request', (_req, res) => {
    open++;
    res.once('close', () => open--);
  });
  let closed: Promise<void> | undefined;
  const close = () => {
    closed ??= (async () => {
      queue.stop();
      news.stop();
      notices?.stop();
      // A review does not outlive the app: its agents end now.
      const reviewsEnded = runs.close();
      // Only this server's connection to the host closes; the sessions keep running.
      terminals.close();
      // Open WebSockets would hold the port: close them with the server.
      for (const c of app.websocketServer?.clients ?? []) c.terminate();
      const done = app.close();
      // It takes no new connection now, but it would wait for each one that is open: a request in flight keeps its
      // connection alive after the answer, and Chromium opens spare connections that ask nothing.
      const end = Date.now() + (o.closeMs ?? CLOSE_MS);
      while ((open > 0 || busy.size > 0) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
      for (const s of sockets) s.destroy();
      await Promise.all([done, reviewsEnded]);
    })();
    return closed;
  };
  try {
    await app.listen({ host: '127.0.0.1', port: o.port });
  } catch (e) {
    await close();
    // Usually a running cockpit on a fixed port: never suggest a second server on another port.
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw Object.assign(new Error(`port ${o.port} is in use; a cockpit may already be running`), { code: 'EADDRINUSE' });
    }
    throw e;
  }
  const addr = app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : o.port;
  allowedHosts.push(`127.0.0.1:${port}`, `localhost:${port}`);
  // Only a listening server advances the queue: a second cockpit that failed to bind must not start beads.
  queue.start();
  news.start();
  notices?.start();
  if (!existsSync(join(o.uiDir ?? DEFAULT_UI_DIR, 'index.html'))) ctx.err(uiNotBuiltHint());
  return { port, close };
}
