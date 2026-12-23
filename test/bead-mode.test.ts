// How a bead's branch is made is written down as the bead is started, by whatever starts it, and holds until it goes back to
// Backlog or closes (ADR 0056). These run the real hooks, commands and actions over a stand-in for bd.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { buildCtx } from '../src/cli/ctx.ts';
import { main as work } from '../src/cli/commands/work.ts';
import { Beads, type ListedBead } from '../src/core/bd.ts';
import { closeWontDo, deleteBead, reopenBead } from '../src/core/bead-actions.ts';
import { patchBinding } from '../src/core/binding.ts';
import type { BranchMode } from '../src/core/config.ts';
import { began, markBegan } from '../src/core/presence.ts';
import { releaseClaim } from '../src/core/release.ts';
import { recordStart } from '../src/core/sessions.ts';
import { loadSnapshot } from '../src/core/snapshot.ts';
import { beadMode, keepMode, type Place } from '../src/core/worktree.ts';
import { onPreToolUse } from '../src/hooks/gate.ts';
import { onUserPromptSubmit } from '../src/hooks/prompt.ts';
import { buildTrackDeps, type TrackDeps } from '../src/hooks/runtime.ts';
import { onSessionStart } from '../src/hooks/session.ts';
import { onPostToolUse } from '../src/hooks/track.ts';
import { buildDeps, type HookDeps } from '../src/hooks/common.ts';
import { baseEnv } from './fixtures/env.ts';
import { gitWorkspace } from './fixtures/repo.ts';

const BOTH = [['gitbutler', 'worktree'], ['worktree', 'gitbutler']] as const;
const SID = '11111111-1111-4111-8111-111111111111';

/** bd, as far as these paths use it: the real adapter, with its one call to the program replaced. */
class FakeBeads extends Beads {
  readonly all = new Map<string, ListedBead>();
  constructor(dir: string) {
    super(dir);
    Object.assign(this, { exec: async (args: string[]) => this.run(args) });
  }
  add(id: string, over: Partial<ListedBead> = {}): void {
    this.all.set(id, { id, title: id, status: 'open', priority: 2, issue_type: 'task', labels: ['repo:my app'], dependencies: [], notes: '', ...over });
  }
  run(args: string[]): string {
    const b = this.all.get(args[1] ?? '');
    const at = args.indexOf('--status');
    const status = at >= 0 ? args[at + 1] : args.find((a) => a.startsWith('--status='))?.slice('--status='.length);
    if (args[0] === 'list') return JSON.stringify([...this.all.values()]);
    if (args[0] === 'update' && b && status) b.status = status;
    if (args[0] === 'close' && b) b.status = 'closed';
    if (args[0] === 'reopen' && b) b.status = 'open';
    if (args[0] === 'delete') this.all.delete(args[1]!);
    return '';
  }
}

/** A workspace with GitButler installed, where the setting can be switched. */
function place(first: BranchMode) {
  const w = gitWorkspace();
  const env: NodeJS.ProcessEnv = { ...baseEnv(), HOME: w.ws, USERPROFILE: w.ws, APPDATA: join(w.ws, '..', 'cfg'), XDG_CONFIG_HOME: join(w.ws, '..', 'cfg'), STRAND_WORKSPACE: w.ws, STRAND_BRANCHES: first, STRAND_BUT_PATH: process.execPath, STRAND_DRY_RUN_CLAUDE: '1' };
  const beads = new FakeBeads(w.tracker);
  const real = { beads, snapshot: () => loadSnapshot(beads), approveSpec: async () => ({}), recordBaseline: async () => {}, criteriaChanged: async () => false, startArchive: () => {}, stackHeads: async () => [], messages: async () => undefined };
  const over = <T extends object>(deps: T): T => Object.create(deps, Object.getOwnPropertyDescriptors(real)) as T;
  const hook = () => over<HookDeps>(buildDeps(env));
  const track = () => over<TrackDeps>(buildTrackDeps(env));
  const ctx = () => ({ ...buildCtx(env, { out: () => {}, err: () => {} }), beads });
  const at = (branches: BranchMode): Place => ({ workspaceRoot: w.ws, trackerDir: w.tracker, branches, butPath: process.execPath });
  /** What Claude does with one shell command: the gate, the command, then the tracking. */
  const shell = async (command: string, run: () => void, sid = SID) => {
    const input = { session_id: sid, cwd: w.repo, tool_name: 'Bash', tool_input: { command } };
    const gate = await onPreToolUse(input, track());
    assert.doesNotMatch(JSON.stringify(gate), /deny/);
    run();
    await onPostToolUse({ ...input, tool_response: { stdout: '' } }, track());
  };
  return {
    w, env, beads, hook, track, ctx, shell,
    set: (m: BranchMode) => void (env.STRAND_BRANCHES = m),
    mode: (id: string, branches: BranchMode) => beadMode(at(branches), beads.all.get(id)!),
    prompt: (prompt: string, sid = SID) => onUserPromptSubmit({ session_id: sid, cwd: w.repo, prompt }, hook(), {}),
    claim: (id: string, sid = SID) => shell(`bd update ${id} --claim`, () => void (beads.all.get(id)!.status = 'in_progress'), sid),
  };
}
type P = ReturnType<typeof place>;

/** Every way a bead is started. */
const STARTS: [string, (p: P, id: string) => Promise<unknown>][] = [
  ['/strand:work in a chat', (p, id) => p.prompt(`/strand:work ${id}`)],
  ['a claim by Claude', (p, id) => p.claim(id)],
  ['a claim the gate did not see', async (p, id) => {
    p.beads.all.get(id)!.status = 'in_progress';
    await onPostToolUse({ session_id: SID, cwd: p.w.repo, tool_name: 'Bash', tool_input: { command: `bd update ${id} --claim` }, tool_response: {} }, p.track());
  }],
  ['a claim after another bead of the chat', async (p, id) => {
    p.beads.add('t-first');
    await p.prompt('/strand:work t-first');
    p.beads.all.get('t-first')!.status = 'closed';
    await p.claim(id);
    await p.prompt('go on');
  }],
  ['a child of an epic that the chat walks', async (p, id) => {
    p.beads.add('t-e', { issue_type: 'epic' });
    p.beads.all.get(id)!.dependencies = [{ issue_id: id, depends_on_id: 't-e', type: 'parent-child' }];
    await p.prompt('/strand:work t-e');
    await p.claim(id);
  }],
  ['an approved plan', (p, id) =>
    onPostToolUse({ session_id: SID, cwd: p.w.repo, tool_name: 'ExitPlanMode', tool_input: { plan: `Bead: ${id}` }, tool_response: {} }, p.track())],
  ['a closed bead that is reopened in progress', async (p, id) => {
    Object.assign(p.beads.all.get(id)!, { status: 'closed', notes: 'plan-approved 2026-12-01T00:00:00Z' });
    assert.equal((await reopenBead(p.ctx(), id)).status, 'in_progress');
  }],
];

for (const [how, start] of STARTS) {
  test(`AT-6 ${how}: the bead keeps the way it began, whichever way the setting is switched`, async () => {
    for (const [first, then] of BOTH) {
      const p = place(first);
      p.beads.add('t-1');
      await start(p, 't-1');
      assert.equal(p.beads.all.get('t-1')!.status, 'in_progress');
      assert.equal(began(p.w.tracker, 't-1'), first);
      assert.equal(p.mode('t-1', first), first);
      assert.equal(p.mode('t-1', then), first, `switched to ${then}`);
    }
  });
}

test('AT-6 strand work writes down how the bead begins, before it claims it', async () => {
  for (const [first, then] of BOTH) {
    const p = place(first);
    p.beads.add('t-1');
    const claim = p.beads.claim.bind(p.beads);
    let atClaim: BranchMode | undefined;
    p.beads.claim = async (id) => ((atClaim = began(p.w.tracker, id)), claim(id));
    assert.equal(await work(['t-1'], p.ctx()), 0);
    assert.equal(atClaim, first);
    assert.equal(p.mode('t-1', then), first);
  }
});

test('a session resumed for a bead in Backlog starts the bead anew: the folder the session began in says nothing about it', async () => {
  const p = place('worktree');
  p.beads.add('t-1');
  await p.prompt('/strand:work t-1');
  p.beads.all.get('t-1')!.status = 'open';
  assert.equal(await work(['t-1', '--resume', SID], p.ctx()), 0);
  assert.equal(p.beads.all.get('t-1')!.status, 'in_progress');
  assert.equal(began(p.w.tracker, 't-1'), 'worktree');
});

test('a held bead that nobody started gets no mark when the setting is switched, and one that was started does', () => {
  const p = place('gitbutler');
  for (const status of ['blocked', 'deferred']) {
    p.beads.add(`t-${status}`, { status });
    p.beads.add(`t-${status}-begun`, { status });
    recordStart(p.w.tracker, { sessionId: `s-${status}`, beadId: `t-${status}-begun` });
  }
  p.beads.add('t-branch', { status: 'blocked', labels: ['branch:me/topic'] });
  const at: Place = { workspaceRoot: p.w.ws, trackerDir: p.w.tracker, branches: 'gitbutler', butPath: process.execPath };
  for (const b of p.beads.all.values()) keepMode(at, b);
  const marked = [...p.beads.all.keys()].filter((id) => began(p.w.tracker, id) !== undefined);
  assert.deepEqual(marked, ['t-blocked-begun', 't-deferred-begun', 't-branch']);
});

test('AT-6 what Claude is told of a bead with no worktree and no branch yet does not change with the setting', async () => {
  const p = place('worktree');
  p.beads.add('t-1');
  await p.prompt('/strand:work t-1');
  p.set('gitbutler');
  const said = await p.prompt('go on');
  assert.match(said.additionalContext!, /Worktree: none yet/);
  const gate = async (tool_name: string, tool_input: Record<string, unknown>) =>
    JSON.stringify(await onPreToolUse({ session_id: SID, cwd: p.w.repo, tool_name, tool_input }, p.track()));
  p.beads.all.get('t-1')!.notes = 'plan-approved 2026-12-01T00:00:00Z';
  assert.match(await gate('Bash', { command: 'but branch new me/x' }), /works in a git worktree, not in GitButler/);
  assert.match(await gate('Edit', { file_path: join(p.w.repo, 'a.txt') }), /has no git worktree yet/);
});

const ENDS: [string, (p: P) => Promise<unknown>, string][] = [
  ['released to Backlog', (p) => releaseClaim(p.ctx(), 't-1', { hasLiveTerminal: false }), 'open'],
  ['put back by Claude', (p) => p.shell('bd update t-1 --status open', () => void (p.beads.all.get('t-1')!.status = 'open')), 'open'],
  ['closed by Claude', (p) => p.shell('bd close t-1', () => void (p.beads.all.get('t-1')!.status = 'closed')), 'closed'],
  ['closed on its merge', (p) => p.beads.close('t-1', 'merged'), 'closed'],
  ["closed as won't do", (p) => closeWontDo(p.ctx(), 't-1', 'no', { hasLiveTerminal: false }), 'closed'],
];
for (const [how, end, status] of ENDS) {
  test(`a bead ${how} and started again in a chat follows the setting, as strand work does`, async () => {
    for (const [first, then] of BOTH) {
      for (const again of ['/strand:work', 'claim'] as const) {
        const p = place(first);
        p.beads.add('t-1');
        await p.prompt('/strand:work t-1');
        await end(p);
        assert.equal(began(p.w.tracker, 't-1'), undefined, 'the mark is gone');
        const b = p.beads.all.get('t-1')!;
        assert.equal(b.status, status);
        b.status = 'open';
        p.set(then);
        const other = '22222222-2222-4222-8222-222222222222';
        await (again === 'claim' ? p.claim('t-1', other) : p.prompt('/strand:work t-1', other));
        assert.equal(p.mode('t-1', then), then, again);
        assert.equal(p.mode('t-1', first), then, again);
      }
    }
  });
}

test('a bead put back outside Strand leaves a mark behind, and the next start does not take it', async () => {
  const p = place('gitbutler');
  p.beads.add('t-1');
  await p.prompt('/strand:work t-1');
  p.beads.all.get('t-1')!.status = 'open';
  assert.equal(p.mode('t-1', 'worktree'), 'worktree', 'in Backlog');
  p.set('worktree');
  await p.claim('t-1', '22222222-2222-4222-8222-222222222222');
  assert.equal(p.mode('t-1', 'gitbutler'), 'worktree');
});

test('a deleted bead leaves no mark', async () => {
  const p = place('worktree');
  p.beads.add('t-1');
  markBegan(p.w.tracker, 't-1', 'worktree');
  await deleteBead(p.ctx(), 't-1', { hasLiveTerminal: false });
  assert.equal(began(p.w.tracker, 't-1'), undefined);
});

test('a bead in progress with no mark is from before the update: a chat of it means GitButler, unless worktrees were ever made here', () => {
  for (const evidence of ['session', 'binding', 'none'] as const) {
    const p = place('worktree');
    p.beads.add('t-1', { status: 'in_progress' });
    if (evidence === 'session') recordStart(p.w.tracker, { sessionId: SID, beadId: 't-1' });
    if (evidence === 'binding') patchBinding(p.w.tracker, SID, { bead: 't-1' });
    assert.equal(p.mode('t-1', 'worktree'), evidence === 'none' ? 'worktree' : 'gitbutler', evidence);
    mkdirSync(join(p.w.tracker, '.strand', 'worktrees'), { recursive: true });
    assert.equal(p.mode('t-1', 'worktree'), 'worktree', 'they had chosen git worktrees');
  }
});

test('the first prompt or start of a chat after the update writes down how its bead began', async () => {
  for (const hook of ['prompt', 'start'] as const) {
    const p = place('gitbutler');
    p.beads.add('t-1', { status: 'in_progress' });
    patchBinding(p.w.tracker, SID, { bead: 't-1' });
    if (hook === 'prompt') await p.prompt('go on');
    else await onSessionStart({ session_id: SID, source: 'resume', cwd: p.w.repo }, p.hook(), {}, { budgetMs: 0 });
    assert.equal(began(p.w.tracker, 't-1'), 'gitbutler', hook);
  }
});

test('a mark that cannot be written costs the prompt nothing', async () => {
  const p = place('worktree');
  p.beads.add('t-1');
  await p.prompt('/strand:work t-1');
  p.beads.add('t-2', { status: 'in_progress' });
  patchBinding(p.w.tracker, SID, { bead: 't-2' });
  const d = p.hook();
  Object.defineProperty(d, 'butPath', { get: () => { throw new Error('config gone'); } });
  assert.throws(() => keepMode(d, p.beads.all.get('t-2')!));
  assert.match((await onUserPromptSubmit({ session_id: SID, cwd: p.w.repo, prompt: 'go on' }, d, {})).additionalContext!, /this session is bead t-2/);
});

test('beadMode reads the session index once at most, and not at all for a marked bead or with no GitButler', (t) => {
  const p = place('worktree');
  p.beads.add('t-1', { status: 'in_progress' });
  recordStart(p.w.tracker, { sessionId: SID, beadId: 't-1' });
  let reads = 0;
  const real = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', ((...a: Parameters<typeof real>) => (String(a[0]).endsWith('sessions') && reads++, real(...a))) as typeof real);
  syncBuiltinESMExports();
  const { PATH } = process.env;
  t.after(() => (t.mock.restoreAll(), syncBuiltinESMExports(), (process.env.PATH = PATH)));
  const count = (f: () => void) => ((reads = 0), f(), reads);
  assert.equal(count(() => p.mode('t-1', 'worktree')), 1);
  process.env.PATH = '';
  assert.equal(count(() => assert.equal(beadMode({ workspaceRoot: p.w.ws, trackerDir: p.w.tracker, branches: 'worktree' }, p.beads.all.get('t-1')!), 'worktree')), 0);
  markBegan(p.w.tracker, 't-1', 'gitbutler');
  assert.equal(count(() => p.mode('t-1', 'worktree')), 0);
});
