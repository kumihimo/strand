// The cockpit's themes (ADR 0032), as pure rules shared by the page and the desktop app's main process. No DOM and
// no Node imports: the page passes its storage and media-query answers, main passes nativeTheme's.

/** What the viewer picks in View > Theme. System follows the OS. */
export const THEMES = ['system', 'light', 'dark', 'contrast'] as const;
export type ThemeChoice = (typeof THEMES)[number];
/** What View > Theme and Settings call them. */
export const THEME_NAMES: Record<ThemeChoice, string> = { system: 'System', light: 'Light', dark: 'Dark', contrast: 'High contrast' };
/** The theme actually shown. */
export type Theme = Exclude<ThemeChoice, 'system'>;

/** The viewer's choice in the page's localStorage: a per-viewer preference, not config (ADR 0005). */
export const THEME_KEY = 'strand.theme';

export type ThemeStorage = Pick<Storage, 'getItem' | 'setItem'>;
/** The OS preferences System follows: `prefers-color-scheme: dark` and `prefers-contrast: more`. */
export type OsTheme = { dark: boolean; moreContrast: boolean };

/** Exactly one of the four names; anything else is System. */
export function parseTheme(v: unknown): ThemeChoice {
  return typeof v === 'string' && (THEMES as readonly string[]).includes(v) ? (v as ThemeChoice) : 'system';
}

/** The stored choice; System when nothing is stored, the value is bad, or storage throws or is absent. */
export function readTheme(storage: ThemeStorage | undefined): ThemeChoice {
  try {
    return parseTheme(storage?.getItem(THEME_KEY));
  } catch {
    return 'system';
  }
}

/** Remembers the choice; when storage throws, the choice still applies and is forgotten on reload. */
export function writeTheme(choice: ThemeChoice, storage: ThemeStorage | undefined): void {
  try {
    storage?.setItem(THEME_KEY, choice);
  } catch {
    // Not remembered, still applied.
  }
}

/** System is High contrast when the OS asks for more contrast, else dark or light by the OS's mode. */
export function resolveTheme(choice: ThemeChoice, os: OsTheme): Theme {
  if (choice !== 'system') return choice;
  if (os.moreContrast) return 'contrast';
  return os.dark ? 'dark' : 'light';
}

/** The classes on `<html>`: shadcn's `dark`, and `contrast` on top of it (its block overrides the dark tokens). */
export function themeClasses(t: Theme): string[] {
  if (t === 'contrast') return ['dark', 'contrast'];
  return t === 'dark' ? ['dark'] : [];
}

/** Sets exactly the theme's classes on `root`, leaving its other classes alone. */
export function applyTheme(root: { classList: { toggle(c: string, on: boolean): unknown } }, t: Theme): void {
  const on = themeClasses(t);
  for (const c of ['dark', 'contrast']) root.classList.toggle(c, on.includes(c));
}
