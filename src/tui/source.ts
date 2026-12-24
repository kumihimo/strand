// What the TUI reads and writes: the cockpit's read model and the core functions its routes call, in this process.
import { dirname } from 'node:path';
import type { Ctx } from '../cli/ctx.ts';
import { repoDirFor } from '../cli/commands/work.ts';
import { Model } from '../cockpit/model.ts';
import { APPROVED_LINE, STALE, afterWrite, approveShown, containerLive, changesLine, specifyProblem, typeInto } from '../cockpit/shared-actions.ts';
import { requestChanges } from '../core/approve.ts';
import { BdError } from '../core/bd.ts';
import { reopenBead } from '../core/bead-actions.ts';
import { containerQuestion } from '../core/container-rules.ts';
import { PlanError, closeContainer, deleteContainer, placeBeads } from '../core/containers.ts';
import { configPath, homeDir } from '../core/config.ts';
import { BEAD_ID, createBead } from '../core/create-bead.ts';
import { StaleEditError, editBead } from '../core/edit-bead.ts';
import { isContainerType } from '../core/facts.ts';
import { tierName, NO_REVIEW_RUNS } from '../core/review.ts';
import { askStop } from '../core/review-store.ts';
import { queueFile, readQueue } from '../core/queue-store.ts';
import { listRepos } from '../core/repos.ts';
import { liveSessions } from '../core/sessions.ts';
import { loadSnapshot } from '../core/snapshot.ts';
import { PLUGIN_ROOT } from '../core/vendor.ts';
import { HostTerminals, type CockpitTerminals } from '../host/client.ts';
import { oneLine } from '../host/terminal-api.ts';
import { ReviewRuns } from '../review/runs.ts';
import { reviewView, setTier } from '../review/start.ts';
import { changedText } from '../../ui/src/lib/detail.ts';
import { takenOutText } from '../../ui/src/lib/containers.ts';
import { localMinute } from '../../ui/src/lib/date.ts';
import type { Data, Effect, Event, Opened } from './state.ts';
import { NO_SUCH_ID, closedBead, noBead } from '../core/bead-rules.ts';
import { sentence } from '../core/names.ts';

type Write = Extract<Effect, { do: 'approve' | 'changes' | 'create' | 'start' | 'edit-form' | 'edit' | 'end' | 'reopen' | 'place' | 'review' }>;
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

export function createSource(
  ctx: Ctx,
  host: Host = hostOf(ctx),
  model: Model = new Model(ctx),
  runs: Pick<ReviewRuns, 'start' | 'close'> = new ReviewRuns({ root: ctx.pluginRoot ?? PLUGIN_ROOT, node: process.execPath, env: ctx.env }),
): Source {
  const { trackerDir, workspaceRoot } = ctx.config;
  const repos = () => listRepos(workspaceRoot, [trackerDir].filter(Boolean));

  async function start(e: Extract<Write, { do: 'start' }>): Promise<Event | HandOver> {
    if (!BEAD_ID.test(e.id)) throw new Error(NO_SUCH_ID);
    // The screen can be 15 s old: look again.
    const bead = (await loadSnapshot(ctx.beads)).beads.get(e.id);
    if (!bead) throw new Error(noBead(e.id));
    if (bead.status === 'closed') throw new Error(closedBead(e.id));
    const problem = e.start.mode === 'specify' ? specifyProblem(bead) : undefined;
    if (problem) throw new Error(problem);
    repoDirFor(workspaceRoot, bead);
    // A host that cannot be asked is no reason to refuse: the tracker's index below lists its sessions too.
    if (await host.liveFor(e.id).catch(() => undefined)) {
      throw new Error('A session of this bead runs in the cockpit. Work with it there, or stop it there first.');
    }
    const live = liveSessions(trackerDir).filter((x) => x.beadId === e.id);
    if (live.length > 0 && !e.sure) {
      return {
        type: 'ask',
        title: `${e.id} has a live session already`,
        lines: [
          'It runs in another terminal, or ended there unseen. Two sessions on one bead get in each other\'s way.',
          '',
          ...live.map((x) => `${localMinute(x.startedAt)}  ${x.sessionId}`),
        ],
        yes: 'start here anyway',
        effect: { ...e, sure: true },
      };
    }
    const more = e.start.mode === 'resume' ? ['--resume', e.start.sessionId] : e.start.mode === 'specify' ? ['--specify'] : [];
    return { args: ['work', e.id, ...more], what: `strand work ${e.id}` };
  }

  /** Close or delete an epic or a milestone, or the question to ask first. */
  async function end(ctx: Ctx, e: Extract<Write, { do: 'end' }>): Promise<Event> {
    // A host that cannot be asked is no reason to refuse: the question names a chat that may still run.
    const live = await containerLive(host, e.id).catch(() => ({ session: false, chat: false }));
    const o = { token: e.token, live };
    try {
      const r = e.action === 'close' ? await closeContainer(ctx, e.id, o) : await deleteContainer(ctx, e.id, o);
      const verb = e.action === 'close' ? 'Closed' : 'Deleted';
      const warning = afterWrite(`${verb} ${e.id}`, r);
      return { type: 'done', text: warning ?? `${verb} ${e.id}.${e.action === 'close' ? ' O reopens it.' : ''}`, warn: warning !== undefined, ...(e.action === 'delete' ? { gone: e.id } : { closed: e.id }) };
    } catch (err) {
      if (!(err instanceof PlanError)) throw err;
      const q = containerQuestion(err.plan, e.token !== undefined);
      return { type: 'ask', title: q.title, lines: [q.text, ...(q.beads.length ? ['', ...q.beads] : [])], yes: e.action, effect: { ...e, token: err.plan.token } };
    }
  }

  async function write(ctx: Ctx, e: Write): Promise<Event | HandOver> {
    switch (e.do) {
      case 'approve': {
        const r = await approveShown(ctx, e.id, e.version);
        const typed = await typeInto(ctx, host, e.id, APPROVED_LINE);
        const text = `Spec approved.${typed ? ' The running session was told.' : ''}`;
        return r.warn ? { type: 'done', text: `${text} ${r.warn}`, warn: true } : { type: 'done', text };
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
      case 'edit-form':
        model.invalidate();
        return { type: 'edit-form', detail: await model.detail(e.id) };
      case 'edit': {
        try {
          const r = await editBead(ctx, e.id, e.changes, { version: e.version, known: repos() });
          return { type: 'done', text: r.warning ?? `Saved ${e.id}: ${changedText(r.changed)}.`, warn: r.warning !== undefined };
        } catch (err) {
          if (!(err instanceof StaleEditError)) throw err;
          model.invalidate();
          return { type: 'edit-form', detail: await model.detail(e.id), stale: true };
        }
      }
      case 'end':
        return end(ctx, e);
      case 'reopen':
        await reopenBead(ctx, e.id);
        return { type: 'done', text: `Reopened ${e.id}.` };
      case 'place': {
        const { changed } = await placeBeads(ctx, e.kind, e);
        if (e.into !== null) return { type: 'done', text: `Added ${changed} bead${changed === 1 ? '' : 's'} to ${e.into}.` };
        const type = (await loadSnapshot(ctx.beads)).beads.get(e.ids[0]!)?.issue_type ?? '';
        return { type: 'done', text: takenOutText(e.kind, e.ids[0]!, type) };
      }
      case 'start':
        return start(e);
      case 'review': {
        if (e.act === 'stop') {
          if (!askStop(trackerDir, e.id)) throw new Error(NO_REVIEW_RUNS);
          return { type: 'done', text: 'Stopping the review.' };
        }
        if ('set' in e.act) {
          await setTier(ctx, await ctx.beads.show(e.id), e.act.set);
          return { type: 'done', text: `Tier: ${tierName(e.act.set)}.` };
        }
        await runs.start(e.id, e.act.start, await model.pullHead(e.id).catch(() => undefined));
        return { type: 'done', text: 'The review is running. It stops when you quit.' };
      }
    }
  }

  return {
    async load() {
      model.invalidate();
      // Asked together, so all of them share one `bd list`.
      const [board, epics, milestones] = await Promise.all([model.board(), model.epics(), model.milestones()]);
      const queue = readQueue(queueFile(ctx.env, process.platform, homeDir(ctx.env)), ctx.err);
      return { board, epics, milestones, queue, repos: repos(), at: Date.now() };
    },
    async open(id) {
      const terminals = host.list().then(
        async (list) => {
          const state = await host.host();
          return { terminals: list, hostProblem: 'notAnswering' in state && state.notAnswering ? `${sentence(state.message)} Its sessions may be missing here.` : undefined };
        },
        (e) => ({ terminals: [], hostProblem: `The sessions of the cockpit could not be read. ${sentence(oneLine(e))}` }),
      );
      const [detail, t] = await Promise.all([model.detail(id), terminals]);
      if (isContainerType(detail.type)) return { detail, ...t };
      const head = await model.pullHead(id).catch(() => undefined);
      return { detail, ...t, review: await reviewView(ctx, await ctx.beads.show(id), head) };
    },
    async run(e) {
      // What the core functions had to say, such as a line that was not typed. It goes with the result, which would
      // otherwise take its place on the screen.
      const said: string[] = [];
      try {
        const r = await write({ ...ctx, err: (l) => void said.push(l.replace(/^cockpit: /, '')) }, e);
        return 'type' in r && r.type === 'done' && said.length > 0 ? { ...r, text: [r.text, ...said.map(sentence)].join(' '), warn: true } : r;
      } catch (err) {
        if (err instanceof StaleEditError) return { type: 'failed', text: `${STALE} Not approved. Check the newer spec, then approve again.` };
        return { type: 'failed', text: messageOf(err) };
      } finally {
        model.invalidate();
      }
    },
    changed: () => model.invalidate(),
    close: () => {
      void runs.close();
      host.close();
    },
  };
}
