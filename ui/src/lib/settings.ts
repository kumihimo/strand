import type { SettingField } from '../../../src/core/settings.ts';

/** Fields grouped as the Settings screen shows them. */
export const SETTING_GROUPS: readonly [string, readonly string[]][] = [
  ['Folders', ['workspaceRoot', 'trackerDir', 'docsRepo']],
  ['Work in progress', ['wip.build', 'wip.review', 'wip.mode']],
  ['Claude Code', ['claudePath', 'claudeModel', 'claudeEffort', 'claudePermissionMode']],
  ['Git and forge', ['branches', 'branchPrefix', 'prNews', 'giteaUrl', 'artefactsVcs', 'butPath', 'ghPath']],
  ['Notifications', ['notifyApproval', 'notifyFailed', 'notifyReview', 'tray']],
  ['Cockpit', ['cockpit.maxSessions']],
];

/** The group whose settings are switches, each saved as it is pressed. */
export const SWITCH_GROUP = 'Notifications';

/** The form's text per field: the file value, or the value in force for a field the env sets (shown read-only). */
export function draftOf(fields: readonly SettingField[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of fields) {
    const v = f.envVar ? f.effective : f.file;
    out[f.key] = v === undefined || v === null ? '' : String(v);
  }
  return out;
}

/** Shown in an empty field: the value that applies when the file has none. */
export function placeholderOf(f: SettingField): string {
  return f.file === undefined && f.effective !== undefined ? String(f.effective) : '';
}

/**
 * The PUT body: only fields the engineer changed, never one the env sets. An emptied field is sent as `''`, which
 * removes it from the file. A number field sends a number when its text parses, else the text, so the server
 * names the problem.
 */
export function patchOf(fields: readonly SettingField[], draft: Record<string, string>): Record<string, unknown> {
  const before = draftOf(fields);
  const patch: Record<string, unknown> = {};
  for (const f of fields) {
    if (f.envVar) continue;
    const text = draft[f.key] ?? '';
    if (text === before[f.key]) continue;
    if (f.kind === 'number') {
      const t = text.trim();
      patch[f.key] = t === '' ? '' : /^-?\d+$/.test(t) ? Number(t) : text;
    } else patch[f.key] = text;
  }
  return patch;
}

/** The draft after the file changed under it: a field nobody touched shows the new value, and typed text stays. */
export function redraft(was: readonly SettingField[], now: readonly SettingField[], draft: Record<string, string>): Record<string, string> {
  const [before, after] = [draftOf(was), draftOf(now)];
  return Object.fromEntries(Object.entries(after).map(([k, v]) => [k, draft[k] === before[k] ? v : (draft[k] ?? v)]));
}

/** The notes under a field. */
export function hintsOf(f: SettingField): string[] {
  const out: string[] = [];
  if (f.envVar) out.push(`Set by ${f.envVar}; unset it to change it here.`);
  if (f.restart) out.push('Applies after the cockpit restarts.');
  if (f.key === 'prNews') out.push('Tells a session when CI fails on its pull request, or somebody comments there.');
  if (f.key === 'notifyFailed') out.push('Not when you stop it yourself.');
  if (f.key === 'tray') out.push('Notifications then go on. Where the desktop shows no tray icons, closing the window quits Strand.');
  if (f.key === 'claudePath') out.push('The full path to the claude program. Empty finds claude on PATH.');
  if (f.key === 'butPath') out.push('The full path to the but program. Empty finds but on PATH. First-run setup fills it in.');
  if (f.key === 'ghPath') out.push('The full path to the gh program. Empty finds gh on PATH. First-run setup fills it in.');
  if (f.key === 'artefactsVcs') out.push('Changing this does not move or convert the artefacts already in the tracker.');
  if (f.key === 'trackerDir' || f.key === 'docsRepo') out.push('Empty uses a folder under the workspace.');
  return out;
}
