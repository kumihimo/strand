// What the TUI reads and writes: the cockpit's read model and the core functions its routes call, in this process.
import { dirname } from 'node:path';
import type { Ctx } from '../cli/ctx.ts';
import { repoDirFor } from '../cli/commands/work.ts';
import { Model } from '../cockpit/model.ts';
import { APPROVED_LINE, STALE, approveShown, changesLine, specifyProblem, typeInto } from '../cockpit/shared-actions.ts';
import { requestChanges } from '../core/approve.ts';
import { BdError } from '../core/bd.ts';
import { configPath, homeDir } from '../core/config.ts';
import { BEAD_ID, createBead } from '../core/create-bead.ts';
import { StaleEditError } from '../core/edit-bead.ts';
import { queueFile, readQueue } from '../core/queue-store.ts';
import { listRepos } from '../core/repos.ts';
import { liveSessions } from '../core/sessions.ts';
import { loadSnapshot } from '../core/snapshot.ts';
import { PLUGIN_ROOT } from '../core/vendor.ts';
import { HostTerminals, type CockpitTerminals } from '../host/client.ts';
import { oneLine } from '../host/terminal-api.ts';
import type { Data, Effect, Event, Opened } from './state.ts';

type Write = Extract<Effect, { do: 'approve' | 'changes' | 'create' | 'start' }>;
/** What the TUI needs of the desktop app's session host. It never starts one. */
type Host = Pick<CockpitTerminals, 'list' | 'liveFor' | 'typeLine' | 'host' | 'close'>;

/** The arguments of `strand` that a start hands the terminal to. */
export type HandOver = { args: string[]; what: string };

export type Source = {
  load(): Promise<Data>;
  open(id: string): Promise<Opened>;
  /** Do a write. The answer is what to tell the state, or a session to hand the terminal to. */
  run(e: Write): Promise<Event | HandOver>;
  /** Something changed the tracker: read it again next time. */
  changed(): void;
  close(): void;
};

/** A client of the running session host. It looks for one and never starts one: the TUI's sessions run in its own terminal. */
export function hostOf(ctx: Ctx): Host {
  const configDir = dirname(configPath(process.platform, ctx.env, homeDir(ctx.env)));
  return new HostTerminals({ configDir, root: ctx.pluginRoot ?? PLUGIN_ROOT, env: ctx.env });
}

const messageOf = (e: unknown): string => (e instanceof BdError ? e.firstStderrLine : oneLine(e));

export function createSource(ctx: Ctx, host: Host = hostOf(ctx), model: Model = new Model(ctx)): Source {
  const { trackerDir, workspaceRoot } = ctx.config;
  const repos = () => listRepos(workspaceRoot, [trackerDir].filter(Boolean));

  async function start(e: Extract<Write, { do: 'start' }>): Promise<Event | HandOver> {
    if (!BEAD_ID.test(e.id)) throw new Error('bead not found');
    // The screen can be 15 s old: look again.
    const bead = (await loadSnapshot(ctx.beads)).beads.get(e.id);
    if (!bead) throw new Error(`bead ${e.id} not found`);
    if (bead.status === 'closed') throw new Error(`bead ${e.id} is closed`);
    const problem = e.start.mode === 'specify' ? specifyProblem(bead) : undefined;
    if (problem) throw new Error(problem);
    repoDirFor(workspaceRoot, bead);
    // A host that cannot be asked is no reason to refuse: the tracker's index below lists its sessions too.
    if (await host.liveFor(e.id).catch(() => undefined)) {
      throw new Error('A session of this bead runs in the desktop app. Work with it there, or stop it there first.');
    }
    const live = liveSessions(trackerDir).filter((x) => x.beadId === e.id);
    if (live.length > 0 && !e.sure) {
      return {
        type: 'ask',
        title: `${e.id} already has a live session`,
        lines: [
          'It runs in another terminal, or was killed there. Two sessions on one bead get in each other\'s way.',
          '',
          ...live.map((x) => `${x.startedAt.replace('T', ' ').slice(0, 16)}  ${x.sessionId}`),
        ],
        yes: 'start here anyway',
        effect: { ...e, sure: true },
      };
    }
    const more = e.start.mode === 'resume' ? ['--resume', e.start.sessionId] : e.start.mode === 'specify' ? ['--specify'] : [];
    return { args: ['work', e.id, ...more], what: `strand work ${e.id}` };
  }

  async function write(ctx: Ctx, e: Write): Promise<Event | HandOver> {
    switch (e.do) {
      case 'approve': {
        const r = await approveShown(ctx, e.id, e.version);
        const typed = await typeInto(ctx, host, e.id, APPROVED_LINE);
        const text = `Spec approved.${typed ? ' The running session was told.' : ''}`;
        return r.warn ? { type: 'done', text: `${text} ${r.warn}.`, warn: true } : { type: 'done', text };
      }
      case 'changes': {
        await requestChanges(ctx, e.id, e.note);
        const typed = await typeInto(ctx, host, e.id, changesLine(e.note));
        return { type: 'done', text: `Change request sent.${typed ? ' The running session was told.' : ''}` };
      }
      case 'create': {
        const b = await createBead(ctx, e.bead, repos());
        return { type: 'done', text: `Created ${b.id}.`, created: b.id };
      }
      case 'start':
        return start(e);
    }
  }

  return {
    async load() {
      model.invalidate();
      // Asked together, so all of them share one `bd list`.
      const [board, brief, epics, milestones, review] = await Promise.all([model.board(), model.brief(), model.epics(), model.milestones(), model.reviewQueue()]);
      const queue = readQueue(queueFile(ctx.env, process.platform, homeDir(ctx.env)), ctx.err);
      return { board, brief, epics, milestones, review, queue, repos: repos(), at: Date.now() };
    },
    async open(id) {
      const terminals = host.list().then(
        async (list) => {
          const state = await host.host();
          return { terminals: list, hostProblem: 'notAnswering' in state && state.notAnswering ? `${state.message}. Its sessions may be missing here.` : undefined };
        },
        (e) => ({ terminals: [], hostProblem: `The desktop app's sessions could not be read: ${oneLine(e)}` }),
      );
      const [detail, t] = await Promise.all([model.detail(id), terminals]);
      return { detail, ...t };
    },
    async run(e) {
      // What the core functions had to say, such as a line that was not typed. It goes with the result, which would
      // otherwise take its place on the screen.
      const said: string[] = [];
      try {
        const r = await write({ ...ctx, err: (l) => void said.push(l.replace(/^cockpit: /, '')) }, e);
        return 'type' in r && r.type === 'done' && said.length > 0 ? { ...r, text: [r.text, ...said.map((l) => `${l}.`)].join(' '), warn: true } : r;
      } catch (err) {
        if (err instanceof StaleEditError) return { type: 'failed', text: `${STALE} Not approved: check the newer spec, then approve again.` };
        return { type: 'failed', text: messageOf(err) };
      } finally {
        model.invalidate();
      }
    },
    changed: () => model.invalidate(),
    close: () => host.close(),
  };
}
