import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import type { ListedBead } from '../src/core/bd.ts';
import { readBinding, writeBinding, writeHandover } from '../src/core/binding.ts';
import { managerFor, recordManagerStart, recordStart } from '../src/core/sessions.ts';
import { snapshotOf } from '../src/core/snapshot.ts';
import type { HookDeps } from '../src/hooks/common.ts';
import { onPreToolUse } from '../src/hooks/gate.ts';
import { onUserPromptSubmit } from '../src/hooks/prompt.ts';
import { onSessionEnd, onSessionStart } from '../src/hooks/session.ts';
import { onStop } from '../src/hooks/stop.ts';
import { onPostToolUse } from '../src/hooks/track.ts';
import { runHook, type GateDeps, type TrackDeps } from '../src/hooks/runtime.ts';
import { baseEnv } from './fixtures/env.ts';
import { tmpDir } from './fixtures/tmp.ts';

const SID = '11111111-0123-4abc-8def-0123456789ab';
const NEXT = '22222222-0123-4abc-8def-0123456789ab';
const ROOT = String.raw`C:\dev`;

function bead(id: string, over: Partial<ListedBead> = {}): ListedBead {
  return { id, title: `title ${id}`, status: 'open', priority: 2, issue_type: 'task', labels: [], dependencies: [], ...over };
}

const BEADS: ListedBead[] = [
  bead('sub-e1', { issue_type: 'epic', title: 'Orders' }),
  bead('sub-e2', { issue_type: 'epic', parent: 'sub-e1' }),
  bead('sub-m1', { issue_type: 'milestone', title: 'MVP' }),
  bead('sub-a1', { parent: 'sub-e1', status: 'in_progress' }),
  // bd list does not always set `parent`.
  bead('sub-b1', { dependencies: [{ issue_id: 'sub-b1', depends_on_id: 'sub-e2', type: 'parent-child' }] as never, labels: ['milestone:sub-m1'] }),
  bead('sub-c1', { status: 'closed', labels: ['milestone:sub-m1'] }),
  bead('sub-d1', { labels: ['milestone:sub-m9'] }),
];

function setup(scope: string | undefined = 'workspace') {
  const trackerDir = tmpDir('strand-hooks-manager-');
  const calls: string[] = [];
  const write = (name: string) => async (...a: unknown[]) => void calls.push([name, ...a].join(' '));
  const deps = {
    trackerDir,
    workspaceRoot: ROOT,
    home: String.raw`C:\Users\Tester`,
    tmpDirs: [String.raw`C:\Temp`],
    wip: { build: 3, review: 3, mode: 'warn' },
    snapshot: async () => snapshotOf(BEADS),
    show: async (id: string) => BEADS.find((b) => b.id === id)!,
    branchOpen: async () => false,
    refExists: async () => true,
    remoteRepo: async () => (calls.push('remoteRepo'), 'acme/svc'),
    mergedPrNumbers: async () => [],
    mergedByChangeId: async () => false,
    stackHeads: async () => (calls.push('stackHeads'), []),
    startArchive: () => void calls.push('archive'),
    now: () => new Date('2026-12-07T12:00:00.000Z'),
    beads: { claim: write('claim'), close: write('close'), comment: write('comment'), addLabel: write('addLabel'), removeLabel: write('removeLabel'), addDep: write('addDep'), note: write('note') },
    approveSpec: write('approveSpec'),
    recordBaseline: write('recordBaseline'),
    criteriaChanged: async () => false,
  } as unknown as HookDeps & GateDeps & TrackDeps;
  if (scope !== undefined) recordManagerStart(trackerDir, { sessionId: SID, scope });
  const gate = (tool_name: string, tool_input: Record<string, unknown>) => onPreToolUse({ session_id: SID, cwd: ROOT, tool_name, tool_input }, deps);
  const bash = async (command: string) => (await gate('Bash', { command })).deny;
  return { deps, calls, trackerDir, gate, bash };
}

const startInput = (o: Partial<{ session_id: string; source: string }> = {}) => ({ session_id: SID, source: 'startup', cwd: ROOT, ...o });
/** The ids of the bead lines, which are `- <id> · ...`. */
const listed = (context: string) => [...context.matchAll(/^- (\S+) ·/gm)].map((m) => m[1]);

test('AT-4 the context names the workspace, the tracker, the rules and every open bead', async () => {
  const t = setup();
  const r = await onSessionStart(startInput(), t.deps, {});
  const c = r.additionalContext!;
  assert.ok(c.startsWith('Strand manager chat: workspace'), c);
  assert.ok(c.includes(`Tracker: ${t.trackerDir}`));
  assert.match(c, /edits? no files/);
  assert.match(c, /approve/);
  assert.deepEqual(listed(c), ['sub-a1', 'sub-b1', 'sub-d1', 'sub-e1', 'sub-e2', 'sub-m1']);
  assert.ok(c.includes('- sub-a1 · title sub-a1 · task · specify'));
  assert.equal(r.sessionTitle, 'Workspace chat');
  // No sweep closes a bead from a manager chat, and no binding is made.
  assert.deepEqual(t.calls, ['archive']);
  assert.deepEqual(readBinding(t.trackerDir, SID), {});
});

test('AT-4 an epic chat lists its descendants and a milestone chat the labelled beads', async () => {
  const e = await onSessionStart(startInput(), setup('sub-e1').deps, {});
  assert.ok(e.additionalContext!.startsWith('Strand manager chat: sub-e1'));
  assert.match(e.additionalContext!, /Orders/);
  assert.deepEqual(listed(e.additionalContext!), ['sub-a1', 'sub-b1', 'sub-e2']);
  const m = await onSessionStart(startInput(), setup('sub-m1').deps, {});
  assert.deepEqual(listed(m.additionalContext!), ['sub-b1', 'sub-c1']);
});

test('AT-4 a failed bead read still gives the scope and the rules', async () => {
  const t = setup('sub-e1');
  t.deps.snapshot = async () => {
    throw new Error('bd is down');
  };
  const c = (await onSessionStart(startInput(), t.deps, {})).additionalContext!;
  assert.ok(c.startsWith('Strand manager chat: sub-e1'));
  assert.match(c, /could not be read/);
});

test('AT-4 later prompts carry one line, and no bead reminder', async () => {
  const t = setup('sub-e1');
  const r = await onUserPromptSubmit({ session_id: SID, prompt: 'what is next?', cwd: ROOT }, t.deps, {});
  assert.ok(r.additionalContext!.startsWith('Strand manager chat: sub-e1'));
  assert.equal(r.additionalContext!.split('\n').length, 1);
  assert.ok(!r.additionalContext!.includes('Bead workflow'));
  t.deps.messages = async () => ['framed'];
  assert.match((await onUserPromptSubmit({ session_id: SID, prompt: 'x' }, t.deps, {})).additionalContext!, /framed$/);
});

test('AT-4 after /clear the new session is the same chat, linked to the one before', async () => {
  const t = setup('sub-e1');
  // Another session's handover in the same folder is not this chat's.
  writeHandover(t.trackerDir, { cwd: ROOT, bead: 'sub-a1', at: t.deps.now().toISOString() });
  await onSessionEnd({ session_id: SID, reason: 'clear', cwd: ROOT, transcript_path: '/t.jsonl' }, t.deps);
  assert.ok(managerFor(t.trackerDir, SID)!.endedAt);
  const env = { STRAND_MANAGER_SCOPE: 'sub-e1', STRAND_MANAGER_SESSION: SID, STRAND_HOST_ID: 'c'.repeat(32) };
  const r = await onSessionStart(startInput({ session_id: NEXT, source: 'clear' }), t.deps, env);
  assert.ok(r.additionalContext!.startsWith('Strand manager chat: sub-e1'));
  const e = managerFor(t.trackerDir, NEXT)!;
  assert.deepEqual([e.scope, e.replaces, e.host], ['sub-e1', SID, 'c'.repeat(32)]);
  assert.deepEqual(readBinding(t.trackerDir, NEXT), {});
  assert.deepEqual(t.calls, ['archive'], 'no bead comment');
});

test('AT-1 a manager chat starts no review by agents', async () => {
  const t = setup();
  assert.match((await t.bash('strand review start sub-a1 --tier deep')) ?? '', /^A review by agents is the engineer's to start/);
  assert.match((await t.bash('bd update sub-a1 --add-label review:deep')) ?? '', /^A review by agents is the engineer's to start/);
  assert.equal(await t.bash('strand review show sub-a1'), undefined);
});

test('a manager chat claims no bead through /strand:work, a plan, a claim seen after the fact or strand none', async () => {
  const t = setup();
  const r = await onUserPromptSubmit({ session_id: SID, prompt: '/strand:work sub-b1', cwd: ROOT }, t.deps, {});
  assert.match(r.additionalContext!, /works no bead/);
  await onPostToolUse({ session_id: SID, cwd: ROOT, tool_name: 'ExitPlanMode', tool_input: { plan: 'Bead: sub-b1' } }, t.deps);
  await onPostToolUse({ session_id: SID, cwd: ROOT, tool_name: 'Bash', tool_input: { command: 'bd update sub-b1 --claim && strand none' } }, t.deps);
  assert.deepEqual(t.calls, []);
  assert.deepEqual(readBinding(t.trackerDir, SID), {});
  assert.equal(managerFor(t.trackerDir, SID)!.scope, 'workspace');
  assert.deepEqual(await onStop({ session_id: SID, cwd: ROOT }, t.deps), {});
});

test('AT-5 a file edit is denied, and the reason says to file a bead instead', async () => {
  const t = setup();
  for (const [tool, key] of [['Edit', 'file_path'], ['Write', 'file_path'], ['NotebookEdit', 'notebook_path']] as const) {
    for (const p of [String.raw`C:\dev\svc\a.ts`, String.raw`C:\dev\docs\adr\0001-x.md`]) {
      const { deny } = await t.gate(tool, { [key]: p });
      assert.match(deny ?? '', /manager chat edits no files/, `${tool} ${p}`);
      assert.match(deny ?? '', /file a bead/i);
    }
  }
  // A stray binding does not open it.
  writeBinding(t.trackerDir, SID, { none: true });
  assert.ok((await t.gate('Edit', { file_path: String.raw`C:\dev\svc\a.ts` })).deny);
  // Scratch files and Claude's own memory are no project work, as in every session.
  assert.deepEqual(await t.gate('Write', { file_path: String.raw`C:\Temp\spec.md` }), {});
});

test('AT-5 the environment names the chat when the index has no entry yet', async () => {
  const t = setup(undefined);
  Object.assign(t.deps, { managerScope: 'workspace' });
  assert.match((await t.gate('Edit', { file_path: String.raw`C:\dev\svc\a.ts` })).deny ?? '', /manager chat/);
});

test('AT-6 a claim, a close, an approval and accepting criteria are denied in every form the parser reads', async () => {
  const t = setup();
  const strand = 'node "C:/app/src/cli/strand.ts"';
  const cases: [RegExp, string[]][] = [
    [/claims? no bead/, [
      'bd update sub-b1 --claim',
      'bd update --claim sub-b1',
      'bd update sub-b1 --claim=true',
      'bd -C "C:/dev/tracker" update sub-b1 --status in_progress',
      'bd update sub-b1 --status=in_progress',
      'bd update sub-b1 -s in_progress',
      'bd update sub-b1 -s=in_progress',
      'bd update sub-b1 --status open --status in_progress',
      'BEADS_DIR=x bd update sub-b1 --claim',
      'bd update --claim',
      'bd ready --claim --json',
      'cd x && bd list && bd update sub-b1 --claim',
      'bash -c "bd update sub-b1 --claim"',
      `${strand} work sub-b1`,
    ]],
    [/closes? no bead/, [
      'bd close sub-b1',
      'bd close',
      'bd done sub-b1',
      'bd --json close sub-b1 --reason "done"',
      'bd update sub-b1 --status closed',
      'bd update sub-b1 --status=closed',
      'bd update sub-b1 -s closed',
      'env X=1 bd close sub-b1',
      'echo hi; bd close sub-b1',
      'bd duplicate sub-b1 --of sub-a1',
      'bd supersede sub-b1 --with sub-a1',
      'bd epic close-eligible',
      'bd todo done sub-b1',
      'bd epic --json close-eligible',
      'bd epic -C d close-eligible',
      'bd todo --json done sub-b1',
      'bd duplicates --auto-merge',
      'bd duplicates --json --auto-merge=true',
      'bd --json=true close sub-b1',
      'bd -qv close sub-b1',
      'bd -CC:/dev/tracker close sub-b1',
    ]],
    [/deletes? no bead/, ['bd delete sub-b1', 'bd --json delete sub-b1 --force', 'bd delete --from-file x.txt']],
    [/approves nothing/, [
      'bd update sub-b1 --append-notes "plan-approved 2026-12-07T12:00:00.000Z"',
      'bd update sub-b1 --append-notes="plan-approved 2026-12-07"',
      'bd update sub-b1 --notes "plan-approved 2026-12-07"',
      'bd update -q --notes="plan-approved 2026-12-07" sub-b1',
      'bd update sub-b1 --notes "looks good\nplan-approved 2026-12-07"',
      "bd update sub-b1 --notes 'looks good\nplan-approved 2026-12-07'",
      "bd update sub-b1 --notes $'looks good\\nplan-approved 2026-12-07'",
      "bd update sub-b1 --notes $'plan-approved 2026-12-07'",
      'bd update sub-b1 --append-notes "plan-approved $(date -u +%FT%TZ)"',
      'bd update sub-b1 --append-notes "plan-approved $NOW"',
      'bd note sub-b1 "plan-approved 2026-12-07"',
      'bd note sub-b1 plan-approved 2026-12-07',
      'bd note sub-b1 plan-approved $(date -Is)',
      'bd note --actor me -q sub-b1 -- plan-approved 2026-12-07',
      "bd note sub-b1 \"$(cat <<'EOF'\nplan-approved 2026-12-07\nEOF\n)\"",
      'bd create "New work" --type task --notes "plan-approved 2026-12-07"',
      'bd new "New work" --append-notes="plan-approved 2026-12-07"',
    ]],
    [/accepts no criteria/, [
      'bd update sub-b1 --append-notes "criteria 0123456789ab"',
      'bd note sub-b1 criteria 0123456789ab',
      'bd create "New work" --notes="criteria 0123456789ab"',
    ]],
    [/approv/, ['strand approve sub-b1', `${strand} approve sub-b1`, `FOO=1 ${strand} approve sub-b1`, `bd list && ${strand} approve sub-b1`]],
    [/criteria/, ['strand criteria accept sub-b1', `${strand} criteria accept sub-b1`]],
  ];
  for (const [re, commands] of cases) for (const c of commands) assert.match((await t.bash(c)) ?? 'allowed', re, c);
  assert.deepEqual(t.calls, []);
});

test('AT-7 bead reads, bead edits, bd create and strand new pass', async () => {
  const t = setup();
  for (const c of [
    'bd list --all --json',
    'bd -C "C:/dev/tracker" show sub-b1',
    'bd ready',
    'bd list --status=in_progress',
    'bd list --status closed',
    'bd update sub-b1 --title "close the --claim gap"',
    'bd update sub-b1 --title "-s closed"',
    "bd update sub-b1 --acceptance '- [ ] bd close works (check: npm test)'",
    'bd update sub-b1 --notes "--claim"',
    'bd update sub-b1 --design-file /tmp/spec.md --priority 1',
    'bd update sub-b1 --status blocked',
    'bd create "New work" --type task --parent sub-e1',
    'bd dep add sub-b1 sub-a1',
    'bd note sub-b1 "Not plan-approved yet; the criteria need a check"',
    'bd note sub-b1 the plan-approved line is missing',
    'bd update sub-b1 --append-notes "Waiting for plan-approved 2026 from the engineer"',
    'bd update sub-b1 --description "plan-approved 2026-12-07"',
    'bd duplicates --json',
    'bd epic status --json',
    'bd todo list',
    'bd todo add "done"',
    'bd comments add sub-b1 "bd close it"',
    'node "C:/app/src/cli/strand.ts" new "New work" --type task --parent sub-e1',
    'strand brief',
    'git log --oneline',
  ]) assert.equal(await t.bash(c), undefined, c);
  // Still denied as in any session with no bead.
  assert.ok(await t.bash('but branch new me/topic'));
  assert.ok(await t.bash('but commit -m x --branch me/topic'));
});

test('the manager rules leave a bead session alone', async () => {
  const t = setup(undefined);
  recordStart(t.trackerDir, { sessionId: SID, beadId: 'sub-a1' });
  writeBinding(t.trackerDir, SID, { bead: 'sub-a1', approved: true });
  assert.deepEqual(await t.gate('Edit', { file_path: String.raw`C:\dev\svc\a.ts` }), {});
  assert.equal(await t.bash('bd update sub-a1 --claim'), undefined);
});

test('AT-8 a gate that throws allows the action, writes to stderr and exits 0', async () => {
  const t = setup();
  Object.defineProperty(t.deps, 'trackerDir', {
    get() {
      throw new Error('config is broken');
    },
  });
  let out = '';
  let err = '';
  let code: number | undefined;
  await runHook((input) => onPreToolUse(input as never, t.deps), 'PreToolUse', {
    stdin: Readable.from([JSON.stringify({ session_id: SID, cwd: ROOT, tool_name: 'Edit', tool_input: { file_path: String.raw`C:\dev\svc\a.ts` } })]),
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
    exit: (c) => (code = c),
  });
  assert.equal(out, '');
  assert.match(err, /config is broken/);
  assert.equal(code, 0);
});

test('AT-5 and AT-8 the real hook process: denies an edit in a chat, and fails open on a broken config', () => {
  const box = tmpDir('strand-hook-proc-');
  const cfg = join(box, 'config', 'strand');
  mkdirSync(cfg, { recursive: true });
  const env = { ...baseEnv(), HOME: box, USERPROFILE: box, STRAND_CONFIG_DIR: cfg, STRAND_MANAGER_SCOPE: 'workspace', TMPDIR: join(box, 'tmp'), TEMP: join(box, 'tmp'), TMP: join(box, 'tmp') };
  const hook = fileURLToPath(new URL('../src/hooks/pre-tool-use.ts', import.meta.url));
  const input = JSON.stringify({ session_id: SID, cwd: '/work', tool_name: 'Edit', tool_input: { file_path: '/work/svc/a.ts' } });
  const go = () => spawnSync(process.execPath, [hook], { input, env, encoding: 'utf8' });
  writeFileSync(join(cfg, 'config.json'), JSON.stringify({ workspaceRoot: box, trackerDir: join(box, 'tracker') }));
  const ok = go();
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /manager chat edits no files/);
  writeFileSync(join(cfg, 'config.json'), '{ not json');
  const broken = go();
  assert.equal(broken.status, 0);
  assert.equal(broken.stdout, '');
  assert.notEqual(broken.stderr, '');
});
