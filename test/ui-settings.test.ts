import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { SettingField } from '../src/core/settings.ts';
import { SETTING_GROUPS, SWITCH_GROUP, draftOf, hintsOf, patchOf, placeholderOf, redraft } from '../ui/src/lib/settings.ts';
import { BRANCHES_NOTE, BRANCH_CHOICES, branchStep } from '../ui/src/lib/branches.ts';
import { BRANCH_MODES, DEFAULT_BRANCHES, SWITCH_KEYS } from '../src/core/config.ts';
import { SETTING_KEYS } from '../src/core/settings.ts';
import { errorFromResponse } from '../ui/src/lib/errors.ts';
import { parseRoute } from '../ui/src/lib/route.ts';

const f = (o: Partial<SettingField> & { key: string }): SettingField => ({ label: o.key, kind: 'text', file: undefined, effective: undefined, restart: false, ...o });

const FIELDS = [
  f({ key: 'wip.build', kind: 'number', file: 3, effective: 3 }),
  f({ key: 'wip.mode', kind: 'choice', choices: ['warn', 'refuse'], effective: 'warn' }),
  f({ key: 'branchPrefix', file: 'kmg', effective: 'kmg' }),
  f({ key: 'claudeModel', file: 'opus', effective: 'sonnet', envVar: 'STRAND_CLAUDE_MODEL' }),
  f({ key: 'trackerDir', kind: 'path', effective: '/w/tracker', restart: true }),
];

test('draftOf shows the file value, or the effective value for a field the env sets', () => {
  assert.deepEqual(draftOf(FIELDS), { 'wip.build': '3', 'wip.mode': '', branchPrefix: 'kmg', claudeModel: 'sonnet', trackerDir: '' });
});

test('placeholderOf shows the value in force when the file has none', () => {
  assert.equal(placeholderOf(FIELDS[4] as SettingField), '/w/tracker');
  assert.equal(placeholderOf(f({ key: 'claudePath', kind: 'path' })), '');
});

test('patchOf sends only changed fields, numbers as numbers, cleared fields as empty, never env-set fields', () => {
  const draft = { ...draftOf(FIELDS), 'wip.build': ' 5 ', 'wip.mode': 'refuse', branchPrefix: '', claudeModel: 'haiku' };
  assert.deepEqual(patchOf(FIELDS, draft), { 'wip.build': 5, 'wip.mode': 'refuse', branchPrefix: '' });
  assert.deepEqual(patchOf(FIELDS, draftOf(FIELDS)), {});
  // A number that does not parse goes as typed, so the server names the field.
  assert.deepEqual(patchOf(FIELDS, { ...draftOf(FIELDS), 'wip.build': 'three' }), { 'wip.build': 'three' });
  assert.deepEqual(patchOf(FIELDS, { ...draftOf(FIELDS), 'wip.build': '' }), { 'wip.build': '' });
});

test('hintsOf names the env variable, the restart and the artefacts caveat', () => {
  assert.deepEqual(hintsOf(FIELDS[3] as SettingField), ['Set by STRAND_CLAUDE_MODEL; unset it to change it here.']);
  assert.deepEqual(hintsOf(FIELDS[4] as SettingField), ['Applies after the cockpit restarts.', 'Empty uses a folder under the workspace.']);
  assert.match(hintsOf(f({ key: 'artefactsVcs', kind: 'choice' })).join(' '), /does not move/);
  assert.match(hintsOf(f({ key: 'claudePath', kind: 'path' })).join(' '), /PATH/);
});

test('errorFromResponse keeps per-field messages', () => {
  const e = errorFromResponse(400, JSON.stringify({ error: 'invalid settings', fields: { 'wip.mode': 'must be one of warn, refuse', bad: 3 } }));
  assert.equal(e.message, 'invalid settings');
  assert.deepEqual(e.fields, { 'wip.mode': 'must be one of warn, refuse' });
  assert.equal(errorFromResponse(400, '{"error":"x"}').fields, undefined);
});

test('parseRoute knows the settings view', () => {
  assert.deepEqual(parseRoute('#/settings'), { view: 'settings' });
});

test('the Claude Code group shows the permission mode, and every setting sits in one group', () => {
  const groups = new Map(SETTING_GROUPS);
  assert.deepEqual(groups.get('Claude Code'), ['claudePath', 'claudeModel', 'claudeEffort', 'claudePermissionMode']);
  assert.deepEqual(SETTING_GROUPS.flatMap(([, keys]) => keys).sort(), [...SETTING_KEYS].sort());
});

test('AT-4 Branches is in Git and forge: git worktrees first, a plain line on each, and what a change applies to', () => {
  assert.ok(SETTING_GROUPS.find(([g]) => g === 'Git and forge')![1].includes('branches'));
  assert.deepEqual(BRANCH_CHOICES.map((c) => [c.value, c.title]), [['worktree', 'Git worktrees'], ['gitbutler', 'GitButler']]);
  assert.deepEqual(BRANCH_CHOICES.map((c) => c.value), [...BRANCH_MODES]);
  assert.equal(BRANCH_CHOICES[0]!.value, DEFAULT_BRANCHES);
  assert.match(BRANCHES_NOTE, /beads you start from now on.*in progress keeps the way it began/);
});

test('AT-5 branchStep: GitButler waits for its install, and everything else is saved as it is pressed', () => {
  const but = (status: 'ok' | 'missing' | 'old', required = false) => ({ name: 'but' as const, status, min: '0.23.5', required });
  const offer = { tool: 'but' as const, title: 'GitButler', licence: { name: 'L', url: 'https://l.example' }, source: 's', action: 'a', after: 'b', upgrade: 'Run but update.', available: true };
  const setup = (status: 'ok' | 'missing' | 'old') => ({ tools: [but(status)], offers: [offer], ready: true });
  assert.deepEqual(branchStep('worktree', undefined, setup('missing')), {}, 'nothing is said of it in worktree mode');
  const waits = branchStep('worktree', 'gitbutler', setup('missing'));
  assert.equal(waits.save, undefined);
  assert.equal(waits.but!.install, true);
  assert.match(waits.note!, /not installed. Beads use git worktrees until it is/);
  assert.deepEqual(branchStep('worktree', 'gitbutler', undefined), {}, 'not known yet');
  assert.deepEqual(branchStep('worktree', 'gitbutler', setup('ok')), { save: 'gitbutler' });
  assert.deepEqual(branchStep('worktree', 'gitbutler', setup('old')), { save: 'gitbutler' });
  assert.deepEqual(branchStep('gitbutler', 'worktree', setup('missing')), { save: 'worktree' });
  assert.deepEqual(branchStep('gitbutler', undefined, setup('ok')), {});
  const inForce = branchStep('gitbutler', undefined, setup('missing'));
  assert.match(inForce.note!, /cannot make branches/);
  assert.equal(inForce.but, undefined, 'the list of tools offers it');
  assert.deepEqual(branchStep('gitbutler', undefined, setup('old')), {}, 'the list of tools says how to upgrade it');
});

test('redraft: a field nobody touched follows the file, and typed text stays', () => {
  const now = FIELDS.map((x) => (x.key === 'branchPrefix' ? { ...x, file: 'new' } : x));
  assert.equal(redraft(FIELDS, now, draftOf(FIELDS)).branchPrefix, 'new');
  assert.equal(redraft(FIELDS, now, { ...draftOf(FIELDS), branchPrefix: 'typed' }).branchPrefix, 'typed');
});

test('AT-5 the notifications have a group of their own with four switches, and the tray says when it cannot help', () => {
  const keys = SETTING_GROUPS.find(([g]) => g === SWITCH_GROUP)![1];
  assert.deepEqual([...keys], [...SWITCH_KEYS]);
  assert.match(hintsOf(f({ key: 'tray', kind: 'choice' })).join(' '), /no tray icons, closing the window quits/);
});
