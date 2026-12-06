import path from 'node:path';
import { COOKIE_NAME } from '../src/cockpit/auth.ts';
import { externalUrl } from '../src/core/links.ts';
import type { Theme, ThemeChoice } from '../src/core/theme.ts';

/**
 * The pure half of the Electron shell (ADR 0022, ADR 0036): the cookie main sets for the server it runs, the
 * environment and profile folder it runs with, and the window's navigation and permission rules. No `electron`
 * import, so the tests run it under plain Node.
 */

const KEY = /^[0-9a-f]{64}$/;
const validPort = (p: unknown): p is number => Number.isInteger(p) && (p as number) >= 1 && (p as number) <= 65535;

export function cockpitOrigin(port: number): string {
  if (!validPort(port)) throw new Error('cockpitOrigin: invalid port');
  return `http://127.0.0.1:${port}`;
}

export type CookieDetails = { url: string; name: string; value: string; httpOnly: true; sameSite: 'strict'; secure: false };

/**
 * The session cookie main sets before the window loads the page, so the key is never in a URL. No `expirationDate`: a session cookie, and the partition is in memory, so it is never on disk.
 */
export function cookieDetails(port: number, key: string): CookieDetails {
  if (!KEY.test(key)) throw new Error('cookieDetails: invalid key');
  return { url: `${cockpitOrigin(port)}/`, name: COOKIE_NAME, value: key, httpOnly: true, sameSite: 'strict', secure: false };
}

/** True only for an http URL on the server's own origin. Fail closed on anything that does not parse. */
export function navigationAllowed(url: string, port: number): boolean {
  try {
    const u = new URL(url);
    return u.username === '' && u.password === '' && u.origin === cockpitOrigin(port);
  } catch {
    return false;
  }
}

/**
 * What the window does with a window.open (a terminal link): never open a child window. An http(s) link is
 * handed to the default browser as `external`; anything else is dropped.
 */
export function windowOpenDecision(url: string): { action: 'deny'; external?: string } {
  const external = externalUrl(url);
  return external === undefined ? { action: 'deny' } : { action: 'deny', external };
}

/** Every permission is denied except writing to the clipboard (the terminal's copy). */
export function permissionAllowed(permission: string): boolean {
  return permission === 'clipboard-sanitized-write';
}

/**
 * The server's env, and the session host's: Electron's own, minus the `ELECTRON_*` variables that would change how
 * the host's Node runs. An unpacked build sets `STRAND_DEV=1`, so its cockpit keeps its own state (`stateDir`); a
 * packaged build drops it, even when started from a dev cockpit's terminal.
 */
export function serverEnv(env: NodeJS.ProcessEnv, o: { packaged: boolean }): NodeJS.ProcessEnv {
  const out = Object.fromEntries(Object.entries(env).filter(([k]) => !k.toUpperCase().startsWith('ELECTRON_') && k !== 'STRAND_DEV'));
  return o.packaged ? out : { ...out, STRAND_DEV: '1' };
}

/**
 * Electron's profile folder, which also scopes the single-instance lock. `STRAND_ELECTRON_PROFILE` wins when set
 * (a demo app beside the real one), and must be an absolute path. Otherwise: Electron's default would be
 * `<appData>/strand`, the strand config folder itself (and on Windows `Strand` is the same folder), so it gets a name
 * of its own. An unpacked build has another, so its lock does not meet the installed app's and both can run.
 */
export function userDataDir(appData: string, o: { packaged: boolean; env?: NodeJS.ProcessEnv }): string {
  const profile = o.env?.STRAND_ELECTRON_PROFILE;
  if (profile !== undefined) {
    if (!path.isAbsolute(profile)) throw new Error(`STRAND_ELECTRON_PROFILE must be an absolute path, not ${JSON.stringify(profile)}`);
    return profile;
  }
  const p = /^[A-Za-z]:\\/.test(appData) ? path.win32 : path.posix;
  return p.join(appData, o.packaged ? 'strand-desktop' : 'strand-desktop-dev');
}

/** Title-bar heights match the header's in ui/src/layout.css. */
const TITLE_BAR_HEIGHT = 44;

/**
 * The window buttons Windows and Linux draw over the header's right end (ADR 0030), in the header's colours for each
 * theme: `--card` and `--foreground` of ui/src/index.css as hex (ADR 0032; the test converts the tokens and compares).
 */
export function titleBarOverlay(t: Theme): { color: string; symbolColor: string; height: number } {
  const [color, symbolColor] = t === 'light' ? ['#ffffff', '#0c0c09'] : t === 'dark' ? ['#1d1d16', '#fbfbf9'] : ['#000000', '#ffffff'];
  return { color, symbolColor, height: TITLE_BAR_HEIGHT };
}

/** Electron's nativeTheme.themeSource for a choice: native menus, scrollbars and dialogs; High contrast is dark. */
export function nativeThemeSource(c: ThemeChoice): 'system' | 'light' | 'dark' {
  return c === 'contrast' ? 'dark' : c;
}

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The page shown when the cockpit server cannot start: what went wrong and what to do. */
export function errorPage(reason: string): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
    '<title>Strand</title>',
    '<style>body{font:15px system-ui,sans-serif;margin:2rem;max-width:48rem;color:#222;background:#fff}',
    '@media (prefers-color-scheme: dark){body{color:#ddd;background:#1b1b1b}}</style>',
    `</head><body><h1>Strand could not start the cockpit</h1><p>${escapeHtml(reason)}</p>`,
    '<p>Fix it and start Strand again.</p></body></html>',
  ].join('');
}
