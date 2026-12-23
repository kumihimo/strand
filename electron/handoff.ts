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
 * The Vite dev server a development app loads the page from (`npm run dev:ui`, ADR 0036): the origin of
 * `STRAND_UI_DEV_URL`, which must be http on 127.0.0.1 or localhost with a port and nothing after it. Vite proxies
 * /api and the WebSocket to the app's server. A packaged app ignores the variable.
 */
export function devUiOrigin(env: NodeJS.ProcessEnv, o: { packaged: boolean }): string | undefined {
  const raw = env.STRAND_UI_DEV_URL;
  if (o.packaged || raw === undefined) return undefined;
  const bad = () => new Error(`STRAND_UI_DEV_URL must be http://127.0.0.1:<port> or http://localhost:<port>, not ${JSON.stringify(raw)}`);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw bad();
  }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost';
  if (u.protocol !== 'http:' || !loopback || u.port === '' || u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw bad();
  return u.origin;
}

/**
 * The session cookie main sets before the window loads the page, so the key is never in a URL. No `expirationDate`: a session cookie, and the partition is in memory, so it is never on disk.
 * With a dev UI origin the cookie goes on that origin, the one the page and its API calls use.
 */
export function cookieDetails(port: number, key: string, devOrigin?: string): CookieDetails {
  if (!KEY.test(key)) throw new Error('cookieDetails: invalid key');
  return { url: `${devOrigin ?? cockpitOrigin(port)}/`, name: COOKIE_NAME, value: key, httpOnly: true, sameSite: 'strict', secure: false };
}

/**
 * True only for an http URL on the page's origin: the server's, or the dev UI origin when there is one. Fail closed
 * on anything that does not parse.
 */
export function navigationAllowed(url: string, port: number, devOrigin?: string): boolean {
  try {
    const u = new URL(url);
    return u.username === '' && u.password === '' && u.origin === (devOrigin ?? cockpitOrigin(port));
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

/** Every permission is denied except writing to the clipboard (every copy in the page). */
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

/**
 * The locale whose date format the reader chose (ADR 0048). The page's own is the display language, which can be another:
 * Windows in US English with an Australian region. `system` is Electron's `app.getSystemLocale()`: the region on Windows
 * and macOS. On Linux dates follow LC_ALL, else LC_TIME, else LANG, which Chromium does not look at one by one.
 * Undefined, so the page keeps its default, for no locale (`C`) and for anything that is not one.
 */
export function regionLocale({ platform, system, env }: { platform: NodeJS.Platform; system: string; env: NodeJS.ProcessEnv }): string | undefined {
  const raw = (platform === 'linux' && (env.LC_ALL || env.LC_TIME || env.LANG)) || system;
  const tag = raw.replace(/[.@].*$/s, '').replaceAll('_', '-');
  if (!tag || /^(c|posix)$/i.test(tag)) return undefined;
  try {
    return Intl.getCanonicalLocales(tag)[0];
  } catch {
    return undefined;
  }
}

/** The renderer's command line argument the preload reads the locale from: a sandboxed preload has no other data at its start. */
export function localeArgument(locale: string | undefined): string[] {
  return locale === undefined ? [] : [`--strand-locale=${locale}`];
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

/** The scroll bar of the pages the app writes itself, slim and grey as in the cockpit (ui/src/index.css). The grey shows on both of their backgrounds. */
export const PAGE_SCROLL_BAR = [
  ':root{color-scheme:light dark}::-webkit-scrollbar{width:10px;height:10px}',
  '::-webkit-scrollbar-thumb{min-width:32px;min-height:32px;border:2px solid transparent;border-radius:5px;background:rgb(128 128 128/60%) padding-box}',
  // The variable makes Chromium draw the bar again (index.css says why).
  ':hover{--scroll-used:1}:hover::-webkit-scrollbar-thumb{background-color:#808080}',
].join('');

/** The page shown when the cockpit server cannot start: what went wrong and what to do. */
export function errorPage(reason: string): string {
  return [
    '<!doctype html><html><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
    '<title>Strand</title>',
    `<style>${PAGE_SCROLL_BAR}`,
    'body{font:15px system-ui,sans-serif;margin:2rem;max-width:48rem;color:#222;background:#fff}',
    '@media (prefers-color-scheme: dark){body{color:#ddd;background:#1b1b1b}}</style>',
    `</head><body><h1>Strand could not start the cockpit</h1><p>${escapeHtml(reason)}</p>`,
    '<p>Fix it and start Strand again.</p></body></html>',
  ].join('');
}
