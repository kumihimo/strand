import assert from 'node:assert/strict';
import { ForgeAnswers } from '../../src/cockpit/forge-answers.ts';
import { NewsWatch, type WatchedPull } from '../../src/cockpit/news-watch.ts';
import type { NewsMode } from '../../src/core/config.ts';
import type { Forge, Remark } from '../../src/core/forge.ts';
import { entryFor, markNeedsYou, markPrompt, recordStart, writeEntry } from '../../src/core/sessions.ts';
import { Terminals } from '../../src/host/terminals.ts';
import { RecordingPty } from './host-rig.ts';
import { inProcess } from './terminals.ts';
import { tmpDir } from './tmp.ts';

export const S = 1000;
export const HOST = 'c'.repeat(32);

/** The watcher over a stand-in forge and the real terminals with a pty that only records. */
export function rig(name: 'GitHub' | 'Gitea' = 'GitHub') {
  const trackerDir = tmpDir('strand-watch-');
  const cwd = tmpDir('strand-repo-');
  const w = {
    now: Date.parse('2026-11-25T10:00:00.000Z'),
    remarks: [] as Remark[],
    me: 'ada' as string | Error,
    remarksFail: undefined as Error | undefined,
    pulls: [] as WatchedPull[],
    over: [] as string[],
    gone: [] as string[],
    warned: [] as string[],
    asked: 0,
  };
  const forge: Forge = {
    name,
    findPullForBranch: async () => assert.fail('the Model asks this'),
    checks: async () => assert.fail('the Model asks this'),
    remarks: async () => {
      w.asked++;
      if (w.remarksFail) throw w.remarksFail;
      return [...w.remarks];
    },
    me: async () => {
      if (typeof w.me !== 'string') throw w.me;
      return w.me;
    },
    createPull: async () => assert.fail('never'),
  };
  const ptys: RecordingPty[] = [];
  const terminals = new Terminals({ spawn: () => (ptys.push(new RecordingPty()), ptys.at(-1)!), nodePath: 'N', cliPath: 'C', maxSessions: 9, now: () => w.now, env: {} });
  const config = { trackerDir, prNews: 'on' as NewsMode, giteaUrl: 'http://git.example' };
  let answers = new ForgeAnswers({ now: () => w.now });
  const make = () =>
    new NewsWatch({
      config,
      pulls: async () => ({ open: w.pulls, over: (id) => w.over.includes(id), gone: (id) => w.gone.includes(id), prefixes: ['sub'], ids: new Set(['sub-a1', 'sub-b2', 'sub-abc']) }),
      answers: (answers = new ForgeAnswers({ now: () => w.now })),
      terminals: inProcess(terminals),
      warn: (l) => w.warned.push(l),
      now: () => w.now,
    });
  let watch = make();
  /** The index says when a session began by the clock of this rig. */
  const began = (sessionId: string) => writeEntry(trackerDir, { ...entryFor(trackerDir, sessionId)!, startedAt: new Date(w.now).toISOString() });
  const pull = (id = 'sub-a1', number = 7, parent?: string): WatchedPull => {
    const p: WatchedPull = {
      id, ...(parent ? { parent } : {}), forge, owner: 'acme', repo: 'app',
      pull: { number, state: 'open', merged: false, headSha: 's1', headRef: 'b', url: 'http://evil.example/x', updatedAt: 'u0', author: 'ada' },
      checks: { state: 'success', failed: [], done: true },
    };
    w.pulls.push(p);
    return p;
  };
  /** A session in a Strand terminal that finished a turn and waits. */
  const session = (id = 'sub-a1') => {
    const t = terminals.start({ beadId: id, mode: 'work', cwd });
    recordStart(trackerDir, { sessionId: t.sessionId, beadId: id, host: HOST });
    began(t.sessionId);
    markPrompt(trackerDir, t.sessionId, new Date(w.now));
    w.now += S;
    markNeedsYou(trackerDir, t.sessionId, new Date(w.now));
    return { ...t, pty: ptys.at(-1)! };
  };
  const tick = (s = 30) => {
    w.now += s * S;
    return watch.tick();
  };
  let n = 0;
  const say = (p: WatchedPull, key: string, by = 'bob') => {
    w.remarks.push({ key, by });
    p.pull.updatedAt = `u${++n}`;
  };
  const fail = (p: WatchedPull, sha: string, names: string[], done = true) => {
    p.pull.headSha = sha;
    p.checks = { state: 'failure', failed: names, done };
  };
  /** The engineer sends a prompt, and Claude has answered it. */
  const turn = (s: { sessionId: string }) => {
    markPrompt(trackerDir, s.sessionId, new Date(w.now));
    markNeedsYou(trackerDir, s.sessionId, new Date(w.now));
  };
  return { trackerDir, w, config, cwd, terminals, ptys, pull, session, began, turn, tick, say, fail, answers: () => answers, watch: () => watch, restart: () => (watch = make()) };
}

export const typed = (s: { pty: RecordingPty }) => s.pty.written;
