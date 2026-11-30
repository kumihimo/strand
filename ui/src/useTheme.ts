import { useCallback, useEffect, useState } from 'react';
import { applyTheme, readTheme, resolveTheme, writeTheme, type OsTheme, type ThemeChoice, type ThemeStorage } from '../../src/core/theme.ts';

const DARK = '(prefers-color-scheme: dark)';
const MORE_CONTRAST = '(prefers-contrast: more)';

/** localStorage, or undefined where touching it throws (blocked site data). */
function storage(): ThemeStorage | undefined {
  try {
    return localStorage;
  } catch {
    return undefined;
  }
}

const osTheme = (): OsTheme => ({ dark: matchMedia(DARK).matches, moreContrast: matchMedia(MORE_CONTRAST).matches });

/** Applies the stored theme to <html>. main.tsx calls it before the first render, so the page never flashes. */
export function applyStoredTheme(): void {
  applyTheme(document.documentElement, resolveTheme(readTheme(storage()), osTheme()));
}

/**
 * The viewer's theme (ADR 0032): the choice from View > Theme, kept in localStorage and applied as classes on
 * <html>. System follows the OS while the page is open. In the desktop app main hears the choice too, for its
 * title bar, native theme and macOS menu.
 */
export function useTheme(): { theme: ThemeChoice; choose: (t: ThemeChoice) => void } {
  const [theme, setTheme] = useState<ThemeChoice>(() => readTheme(storage()));

  useEffect(() => {
    const apply = () => applyTheme(document.documentElement, resolveTheme(theme, osTheme()));
    apply();
    window.strandMenu?.run(`theme-${theme}`);
    if (theme !== 'system') return;
    const queries = [matchMedia(DARK), matchMedia(MORE_CONTRAST)];
    for (const q of queries) q.addEventListener('change', apply);
    return () => {
      for (const q of queries) q.removeEventListener('change', apply);
    };
  }, [theme]);

  const choose = useCallback((t: ThemeChoice) => {
    writeTheme(t, storage());
    setTheme(t);
  }, []);
  return { theme, choose };
}
