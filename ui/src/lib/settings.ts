import type { SettingField } from '../../../src/core/settings.ts';

/** The sections of Settings in order: their place in the address, their name, and the settings of config.json in each. */
export const SETTINGS_SECTIONS = [
  // The theme is not in config.json: it is this window's own (ADR 0032).
  { id: 'appearance', title: 'Appearance', keys: [] },
  { id: 'workspace', title: 'Workspace', keys: ['workspaceRoot', 'trackerDir', 'docsRepo', 'artefactsVcs'] },
  { id: 'claude-code', title: 'Claude Code', keys: ['claudeModel', 'claudeEffort', 'claudePermissionMode', 'cockpit.maxSessions'] },
  { id: 'git', title: 'Git and pull requests', keys: ['branches', 'branchPrefix', 'prNews', 'giteaUrl'] },
  { id: 'work-in-progress', title: 'Work in progress', keys: ['wip.build', 'wip.review', 'wip.mode'] },
  { id: 'notifications', title: 'Notifications', keys: ['notifyApproval', 'notifyFailed', 'notifyReview', 'tray'] },
  { id: 'tools', title: 'Tools', keys: ['claudePath', 'butPath', 'ghPath'] },
] as const satisfies readonly { id: string; title: string; keys: readonly string[] }[];
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number]['id'];
export const isSettingsSection = (v: string | undefined): v is SettingsSection => SETTINGS_SECTIONS.some((s) => s.id === v);

/**
 * What a setting is changed with. All but `text` are saved as they are made. `cards` is BranchChoice, whose choices each
 * need a line. `model` is a dropdown of the names Claude Code has, with a text field for any other.
 */
export type SettingControl = 'switch' | 'toggle' | 'dropdown' | 'cards' | 'model' | 'text';
export const CONTROLS: Readonly<Record<string, SettingControl>> = {
  workspaceRoot: 'text',
  trackerDir: 'text',
  docsRepo: 'text',
  artefactsVcs: 'toggle',
  claudeModel: 'model',
  claudeEffort: 'dropdown',
  claudePermissionMode: 'dropdown',
  'cockpit.maxSessions': 'text',
  branches: 'cards',
  branchPrefix: 'text',
  prNews: 'switch',
  giteaUrl: 'text',
  'wip.build': 'text',
  'wip.review': 'text',
  'wip.mode': 'toggle',
  notifyApproval: 'switch',
  notifyFailed: 'switch',
  notifyReview: 'switch',
  tray: 'switch',
  claudePath: 'text',
  butPath: 'text',
  ghPath: 'text',
};

/** Saved together: the tracker and the docs follow the workspace where they have no folder of their own, and sessions read them at once. */
export const FOLDERS: readonly string[] = ['workspaceRoot', 'trackerDir', 'docsRepo'];

/** The names of the choices of each toggle group and dropdown, by the value that is stored. */
export const CHOICE_NAMES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  artefactsVcs: { none: 'None', git: 'Git', 'git-lfs': 'Git LFS' },
  claudeModel: { opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku', fable: 'Fable', default: 'Set by Claude Code' },
  claudeEffort: { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Maximum', default: 'Set by Claude Code' },
  claudePermissionMode: { default: 'Set by Claude Code', acceptEdits: 'Accept edits', auto: 'Auto', bypassPermissions: 'Bypass permissions' },
  'wip.mode': { warn: 'Warn', refuse: 'Refuse' },
};

/** One short line under a setting. A line about a restart, a variable or a default joins it or takes its place (`lineOf`). */
const HELP: Readonly<Record<string, string>> = {
  workspaceRoot: 'The folder that holds your repos.',
  trackerDir: 'Empty uses the default folder.',
  docsRepo: 'Empty uses the default folder.',
  artefactsVcs: 'Files already there are not converted.',
  branches: 'Applies to beads you start from now on.',
  branchPrefix: 'Branches are named prefix/topic.',
  prNews: 'Tells a session about failed CI and new comments.',
  notifyFailed: 'Not when you stop it yourself.',
  tray: 'Where there are no tray icons, closing the window quits Strand.',
  claudePath: 'Empty finds claude on PATH.',
  butPath: 'Empty finds but on PATH.',
  ghPath: 'Empty finds gh on PATH.',
};

const textOf = (v: unknown): string => (v === undefined || v === null ? '' : String(v));

/** The text of a field: what the file holds, or what is in force where a variable sets it. */
export const fileText = (f: SettingField): string => textOf(f.envVar ? f.effective : f.file);

/** Shown in an empty field: what applies when the file has nothing. */
export function placeholderOf(f: SettingField): string {
  const v = textOf(fileText(f) === '' ? f.effective : f.default);
  return v && `Default: ${v}`;
}

/** The value a choice shows. */
export const chosenOf = (f: SettingField): string => fileText(f) || textOf(f.effective);

/** The choices of a toggle group or a dropdown, and `also` the values it had before. A value of the file that is not one of them is one more, so it shows and stays. */
export function optionsOf(f: SettingField, also: readonly string[] = []): { value: string; name: string }[] {
  const names = CHOICE_NAMES[f.key] ?? {};
  const now = chosenOf(f);
  const nameOf = (v: string) => (Object.hasOwn(names, v) ? names[v]! : v);
  const known = f.choices ?? Object.keys(names);
  const out = [...known, ...also.filter((v) => !known.includes(v))].map((value) => ({ value, name: `${nameOf(value)}${value === f.default ? ' (default)' : ''}` }));
  if (out.some((o) => o.value === now)) return out;
  return [...out, { value: now, name: f.bad ? `${now} (not known)` : now === textOf(f.effective) ? now : `${now} (not known, ${nameOf(textOf(f.effective))} applies)` }];
}

/** What is sent for a choice. The default is not written: `''` takes the setting out of the file. */
export const choiceValue = (f: SettingField, v: string): string => (v === f.default ? '' : v);

/** What is sent for typed text. A number goes as one when it is one, else as typed, so the server says what is wrong. */
export function typedValue(f: SettingField, text: string): string | number {
  const t = text.trim();
  // A folder can end in a space on Linux and macOS.
  if (f.kind !== 'number') return f.kind === 'path' ? text : t;
  return /^-?\d+$/.test(t) ? Number(t) : t;
}

/** The one line under a setting. */
export function lineOf(f: SettingField, giteaToken = false): string | undefined {
  if (f.envVar) return `Set by ${f.envVar}.`;
  // The hooks and `strand` read the file each time. The app has what it started with.
  if (f.waits) return 'Sessions use it already. Quit and reopen Strand now.';
  const help = f.key === 'giteaUrl' ? `Its token is kept in the keychain (${giteaToken ? '' : 'none '}in use).` : f.kind === 'number' ? fileText(f) && `Default: ${f.default}.` : HELP[f.key];
  return [help, f.restart ? 'Needs a restart.' : ''].filter(Boolean).join(' ') || undefined;
}

/** What is wrong with the value of the file, where Strand cannot start with it. */
export const badLine = (f: SettingField): string | undefined => f.bad && `${JSON.stringify(f.file)} in the config file ${f.bad}.`;

/** A refusal of the server ("must be an absolute path") as a sentence. */
export const sentence = (s: string): string => `${s.charAt(0).toUpperCase()}${s.slice(1)}${/[.!?]$/.test(s) ? '' : '.'}`;
