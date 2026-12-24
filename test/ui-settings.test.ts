import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { SettingField } from '../src/core/settings.ts';
import { CHOICE_NAMES, CONTROLS, SETTINGS_SECTIONS, choiceValue, chosenOf, fileText, lineOf, badLine, optionsOf, placeholderOf, typedValue } from '../ui/src/lib/settings.ts';
import { sentence } from '../src/core/names.ts';
import { BRANCH_CHOICES, branchStep } from '../ui/src/lib/branches.ts';
import { BRANCH_MODES, DEFAULT_BRANCHES, NEWS_MODES } from '../src/core/config.ts';
import { THEMES, THEME_NAMES } from '../src/core/theme.ts';
import { readSettings } from '../src/core/settings.ts';
import { appMenus } from '../ui/src/lib/menubar.ts';
import { menuTemplate } from '../electron/menu.ts';
import { getSettings, saveSettings } from '../ui/src/api.ts';
import { errorFromResponse } from '../ui/src/lib/errors.ts';
import { tmpDir } from './fixtures/tmp.ts';

const f = (o: Partial<SettingField> & { key: string }): SettingField => ({ label: o.key, kind: 'text', file: undefined, effective: undefined, restart: false, ...o });
/** Every setting there is, with nothing saved. */
const dir = tmpDir('strand-ui-settings-');
const ALL = readSettings({ env: { STRAND_CONFIG_DIR: dir, HOME: dir, USERPROFILE: dir }, home: dir }).fields;
const real = (key: string, o: Partial<SettingField> = {}): SettingField => ({ ...ALL.find((x) => x.key === key)!, ...o });

/** What is wrong with the place, the control or the names of a setting. Few and short choices are a toggle group, more or longer ones a dropdown. */
function wrongWith(x: SettingField): string[] {
  const out: string[] = [];
  const homes = SETTINGS_SECTIONS.filter((s) => (s.keys as readonly string[]).includes(x.key)).length;
  if (homes !== 1) out.push(`it is in ${homes} sections`);
  const control = CONTROLS[x.key];
  const onOff = x.choices?.join() === NEWS_MODES.join();
  const names = Object.keys(CHOICE_NAMES[x.key] ?? {});
  const want = x.key === 'branches' ? ['cards'] : x.key === 'claudeModel' ? ['model'] : !x.choices ? ['text'] : onOff ? ['switch'] : x.choices.length > 4 || Object.values(CHOICE_NAMES[x.key] ?? {}).join('').length > 40 ? ['dropdown'] : ['toggle'];
  if (!control || !want.includes(control)) out.push(`its control is ${control}, not ${want.join(' or ')}`);
  if (x.choices && !onOff && x.key !== 'branches') {
    if ([...x.choices].sort().join() !== [...names].sort().join()) out.push(`its choices are ${x.choices.join()}, and ${names.join()} have a name`);
  }
  for (const [value, name] of Object.entries(CHOICE_NAMES[x.key] ?? {})) if (name === value || !/^[A-Z][A-Za-z ]*$/.test(name)) out.push(`${value} is shown as ${name}`);
  return out;
}

test('AT-2 AT-3 every setting is in one section, with the control for its kind and a plain name for each choice', () => {
  assert.deepEqual(ALL.flatMap((x) => wrongWith(x).map((w) => `${x.key}: ${w}`)), []);
  const keys = ALL.map((x) => x.key).sort();
  assert.deepEqual(Object.keys(CONTROLS).sort(), keys, 'no control for a setting there is not');
  assert.deepEqual(SETTINGS_SECTIONS.flatMap((s) => [...s.keys]).sort(), keys);
});

test('AT-2 each control is drawn with the component the table means', () => {
  const src = readFileSync(new URL('../ui/src/components/SettingField.tsx', import.meta.url), 'utf8');
  const drawn: Record<string, [part: string, tag: string]> = { switch: ['OnOff', 'Switch'], toggle: ['Toggle', 'ToggleField'], dropdown: ['Dropdown', 'Select'], model: ['Model', 'Dropdown'], text: ['Text', 'TextInput'] };
  assert.deepEqual([...new Set(Object.values(CONTROLS))].filter((c) => c !== 'cards').sort(), Object.keys(drawn).sort());
  for (const [control, [part, tag]] of Object.entries(drawn)) {
    assert.ok(src.includes(`{control === '${control}' && <${part} {...p} />}`), control);
    const from = src.indexOf(`function ${part}(`);
    assert.notEqual(from, -1, part);
    const end = src.slice(from).search(/\r?\n\}\r?\n/);
    assert.match(src.slice(from, from + end), new RegExp(`<${tag}[\\s>]`), part);
  }
});

test('AT-2 a new setting without a section, a control or names is found out', () => {
  assert.equal(wrongWith(f({ key: 'new' })).length, 2);
  assert.equal(wrongWith(f({ key: 'new', kind: 'choice', choices: ['a', 'b'] })).length, 3);
  assert.equal(wrongWith(real('wip.mode', { choices: ['warn', 'refuse', 'ask'] })).length, 1);
  assert.equal(wrongWith(real('prNews', { choices: ['on', 'off', 'quiet'] })).length, 2);
});

test('AT-4 every setting has a clear label and at most one short line, whatever its state', () => {
  const labels = ALL.map((x) => x.label);
  assert.equal(new Set(labels).size, labels.length);
  for (const l of labels) assert.match(l, /^[A-Z][A-Za-z ,]{2,39}$/);
  for (const x of ALL)
    for (const o of [{}, { waits: true as const }, { envVar: 'STRAND_COCKPIT_MAX_SESSIONS' }])
      for (const token of [true, false]) {
        const line = lineOf({ ...x, ...o }, token);
        if (line !== undefined) assert.match(line, /^[A-Z][^\n\u2014]{0,63}\.$/, `${x.key}: ${line}`);
      }
});

test('AT-5 the line says that a variable sets it, that it needs a restart, and that it waits for one', () => {
  assert.equal(lineOf(real('claudeModel', { envVar: 'STRAND_CLAUDE_MODEL' })), 'Set by STRAND_CLAUDE_MODEL.');
  for (const x of ALL) assert.equal(/restart/.test(lineOf(x) ?? ''), x.restart, x.key);
  assert.equal(lineOf(real('trackerDir', { waits: true })), 'Sessions use it already. Quit and reopen Strand now.');
  assert.equal(lineOf(real('giteaUrl'), true), 'A token is in use. Needs a restart.');
  assert.match(lineOf(real('giteaUrl'))!, /No token is in use\./);
  assert.match(lineOf(real('tray'))!, /Without a tray, closing the window quits Strand/);
});

test('a choice shows what applies, marks the default, and picking the default takes the setting out of the file', () => {
  assert.equal(chosenOf(real('wip.mode')), 'warn');
  assert.deepEqual(optionsOf(real('wip.mode')).map((o) => o.name), ['Warn (default)', 'Refuse']);
  assert.equal(choiceValue(real('wip.mode'), 'warn'), '');
  assert.equal(choiceValue(real('wip.mode'), 'refuse'), 'refuse');
  // Every default is what is in force with nothing saved.
  for (const x of ALL) if (x.default !== undefined) assert.equal(x.default, x.effective, x.key);
  assert.deepEqual(ALL.filter((x) => x.kind === 'number' && x.default === undefined), []);
});

test('AT-2 a value of the file that is not on the list stays and shows', () => {
  const id = real('claudeModel', { file: 'claude-x-1', effective: 'claude-x-1' });
  assert.equal(chosenOf(id), 'claude-x-1');
  assert.deepEqual(optionsOf(id).at(-1), { value: 'claude-x-1', name: 'claude-x-1' });
  const odd = real('claudeEffort', { file: 'huge', effective: 'high' });
  assert.deepEqual(optionsOf(odd).at(-1), { value: 'huge', name: 'huge (not known, High applies)' });
  const bad = real('wip.mode', { file: 'shout', effective: 'warn', bad: 'Use one of warn, refuse.' });
  assert.deepEqual(optionsOf(bad).at(-1), { value: 'shout', name: 'shout (not known)' });
  assert.equal(badLine(bad), 'The config file has "shout". Use one of warn, refuse.');
  assert.equal(badLine(real('wip.mode')), undefined);
  // An id that was in use while the page is open can be picked again.
  assert.deepEqual(optionsOf(real('claudeModel'), ['claude-x-1']).map((o) => o.value), ['opus', 'sonnet', 'haiku', 'fable', 'default', 'claude-x-1']);
  assert.equal(optionsOf(id, ['claude-x-1']).filter((o) => o.value === 'claude-x-1').length, 1);
  const env = real('claudeEffort', { file: 'low', effective: 'max', envVar: 'X' });
  assert.equal(chosenOf(env), 'max');
});

test('a field has the text of the file, and what applies without it as its placeholder', () => {
  assert.equal(fileText(real('wip.build', { file: 5, effective: 5 })), '5');
  assert.equal(placeholderOf(real('wip.build')), 'Default: 3');
  assert.equal(placeholderOf(real('wip.build', { file: 5, effective: 5 })), 'Default: 3', 'emptied, the default applies');
  assert.equal(placeholderOf(real('trackerDir', { file: '/t', effective: '/t' })), '', 'not the value that is being removed');
  assert.equal(fileText(real('trackerDir', { file: '/t', effective: '/e', envVar: 'X' })), '/e');
});

test('the default of a number is said once: in the empty field, or in the line beside a value', () => {
  for (const x of ALL.filter((f) => f.kind === 'number')) {
    assert.equal(lineOf(x), undefined, x.key);
    assert.equal(placeholderOf(x), `Default: ${x.default}`);
    assert.equal(lineOf({ ...x, file: 7, effective: 7 }), `Default: ${x.default}.`);
  }
});

test('typedValue sends a number as one, and as typed when it is none, so the server says what is wrong', () => {
  const n = real('wip.build');
  assert.deepEqual([' 5 ', 'three', '', '1.5'].map((t) => typedValue(n, t)), [5, 'three', '', '1.5']);
  // A folder can end in a space on Linux and macOS. An address, a prefix and a model cannot.
  assert.equal(typedValue(real('workspaceRoot'), '/a b '), '/a b ');
  assert.deepEqual(['giteaUrl', 'branchPrefix', 'claudeModel'].map((k) => typedValue(real(k), ' x ')), ['x', 'x', 'x']);
  assert.equal(sentence('must be a path.'), 'Must be a path.');
});

test('AT-7 the theme has the names of the View menu, in the page and on macOS', () => {
  const names = THEMES.map((t) => THEME_NAMES[t]);
  const view = appMenus({ platform: 'win32', desktop: true, devBuild: false, updateReady: false }).find((m) => m.id === 'view')!.items;
  assert.deepEqual(view.flatMap((e) => (e !== 'separator' && 'choices' in e ? e.choices.map((c) => c.label) : [])), names);
  const mac = menuTemplate({ packaged: true, updateReady: false }).find((m) => m.label === 'View')!.submenu!;
  assert.deepEqual(mac.find((i) => i.label === 'Theme')!.submenu!.map((i) => i.label), names);
});

test('errorFromResponse keeps per-field messages', () => {
  const e = errorFromResponse(400, JSON.stringify({ error: 'A setting has a value Strand cannot use.', fields: { 'wip.mode': 'Use one of warn, refuse', bad: 3 } }));
  assert.equal(e.message, 'A setting has a value Strand cannot use.');
  assert.deepEqual(e.fields, { 'wip.mode': 'Use one of warn, refuse' });
  assert.equal(errorFromResponse(400, '{"error":"x"}').fields, undefined);
});

test('AT-4 Branches offers git worktrees first, with a plain line on each', () => {
  assert.deepEqual(BRANCH_CHOICES.map((c) => [c.value, c.title]), [['worktree', 'Git worktrees'], ['gitbutler', 'GitButler']]);
  assert.deepEqual(BRANCH_CHOICES.map((c) => c.value), [...BRANCH_MODES]);
  assert.equal(BRANCH_CHOICES[0]!.value, DEFAULT_BRANCHES);
  assert.match(lineOf(real('branches'))!, /beads you start from now on/);
});

test('AT-5 branchStep: GitButler waits for its install, and everything else is saved as it is pressed', () => {
  const but = (status: 'ok' | 'missing' | 'old', required = false) => ({ name: 'but' as const, status, min: '0.23.5', required });
  const offer = { tool: 'but' as const, title: 'GitButler', licence: { name: 'L', url: 'https://l.example' }, source: 's', action: 'a', after: 'b', upgrade: 'Run but update.', available: true };
  const setup = (status: 'ok' | 'missing' | 'old') => ({ tools: [but(status)], offers: [offer], ready: true });
  assert.deepEqual(branchStep('worktree', undefined, setup('missing')), {}, 'nothing is said of it in worktree mode');
  const waits = branchStep('worktree', 'gitbutler', setup('missing'));
  assert.equal(waits.save, undefined);
  assert.equal(waits.but!.install, true);
  assert.match(waits.note!, /not installed\. Until it is, beads use git worktrees/);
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

test('a read or a save of the settings ends after a while, and says so', async (t) => {
  let signal: AbortSignal | null | undefined;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    signal = init.signal;
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  });
  for (const ask of [getSettings, () => saveSettings({ tray: 'on' })]) {
    signal = undefined;
    await assert.rejects(ask, /^ApiError: Strand did not answer in time\. Try again\.$/);
    assert.ok(signal, 'it has a limit');
  }
});
