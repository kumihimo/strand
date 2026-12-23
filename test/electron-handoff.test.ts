import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { oklchToRgb, toHex, tokenBlock } from './fixtures/oklch.ts';
import {
  nativeThemeSource,
  titleBarOverlay,
  cockpitOrigin,
  cookieDetails,
  devUiOrigin,
  errorPage,
  navigationAllowed,
  permissionAllowed,
  regionLocale,
  serverEnv,
  userDataDir,
  windowOpenDecision,
} from '../electron/handoff.ts';

const KEY = 'a'.repeat(64);

test('the cookie is the server cookie, HttpOnly, SameSite=Strict, for the loopback origin, with no expiry', () => {
  const c = cookieDetails(4747, KEY);
  assert.deepEqual(c, { url: 'http://127.0.0.1:4747/', name: 'strand_key', value: KEY, httpOnly: true, sameSite: 'strict', secure: false });
  assert.equal('expirationDate' in c, false, 'a session cookie: never written to disk');
  assert.equal(cockpitOrigin(4747), 'http://127.0.0.1:4747');
  assert.throws(() => cookieDetails(0, KEY));
  assert.throws(() => cookieDetails(4747, 'nope'));
});

test('AT-7 navigation is allowed only within the server origin', () => {
  assert.equal(navigationAllowed('http://127.0.0.1:4747/', 4747), true);
  assert.equal(navigationAllowed('http://127.0.0.1:4747/epics?x=1#y', 4747), true);
  for (const url of [
    'http://127.0.0.1:4748/',
    'http://localhost:4747/',
    'https://127.0.0.1:4747/',
    'http://example.com/',
    'file:///etc/passwd',
    'data:text/html,hi',
    'javascript:alert(1)',
    'http://127.0.0.1:4747@evil.example/',
    'not a url',
    '',
  ]) {
    assert.equal(navigationAllowed(url, 4747), false, url);
  }
});

test('STRAND_UI_DEV_URL: a development app loads the page from Vite on the loopback; a packaged app ignores it', () => {
  assert.equal(devUiOrigin({}, { packaged: false }), undefined);
  assert.equal(devUiOrigin({ STRAND_UI_DEV_URL: 'http://127.0.0.1:5173' }, { packaged: true }), undefined);
  assert.equal(devUiOrigin({ STRAND_UI_DEV_URL: 'http://127.0.0.1:5173/' }, { packaged: false }), 'http://127.0.0.1:5173');
  assert.equal(devUiOrigin({ STRAND_UI_DEV_URL: 'http://localhost:5173' }, { packaged: false }), 'http://localhost:5173');
  for (const bad of ['', 'https://127.0.0.1:5173', 'http://example.com:5173', 'http://127.0.0.1', 'http://u:p@127.0.0.1:5173', 'http://127.0.0.1:5173/x', 'http://127.0.0.1:5173/?a', 'nope']) {
    assert.throws(() => devUiOrigin({ STRAND_UI_DEV_URL: bad }, { packaged: false }), /STRAND_UI_DEV_URL/, bad);
  }
});

test('with a dev UI origin the cookie goes on that origin and the window may navigate only within it', () => {
  const dev = 'http://127.0.0.1:5173';
  assert.equal(cookieDetails(4747, KEY, dev).url, 'http://127.0.0.1:5173/');
  assert.equal(cookieDetails(4747, KEY, dev).name, 'strand_key');
  assert.equal(navigationAllowed('http://127.0.0.1:5173/#/board', 4747, dev), true);
  assert.equal(navigationAllowed('http://127.0.0.1:4747/', 4747, dev), false);
  assert.equal(navigationAllowed('http://localhost:5173/', 4747, dev), false);
  assert.equal(navigationAllowed('http://127.0.0.1:5173@evil.example/', 4747, dev), false);
});

test('a window.open never opens a window; only an http(s) link goes to the default browser', () => {
  assert.deepEqual(windowOpenDecision('https://github.com/o/r/pull/1'), { action: 'deny', external: 'https://github.com/o/r/pull/1' });
  assert.deepEqual(windowOpenDecision('http://example.com'), { action: 'deny', external: 'http://example.com/' });
  for (const url of [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,hi',
    'vscode://file/x',
    'about:blank',
    'https://user:pw@example.com/',
    'not a url',
    '',
  ]) {
    assert.deepEqual(windowOpenDecision(url), { action: 'deny' }, url);
  }
});

test('an external link never becomes a navigation of the cockpit window', () => {
  assert.equal(navigationAllowed('https://github.com/o/r/pull/1', 4747), false);
  assert.equal(navigationAllowed('http://example.com/', 4747), false);
});

test('AT-7 permissions are denied except clipboard write', () => {
  assert.equal(permissionAllowed('clipboard-sanitized-write'), true);
  for (const p of ['clipboard-read', 'media', 'geolocation', 'notifications', 'openExternal', 'fullscreen', 'unknown', '']) {
    assert.equal(permissionAllowed(p), false, p);
  }
});

test('serverEnv drops what would make Node behave as Electron or carry Electron flags, and keeps the rest', () => {
  const env = serverEnv({ PATH: '/bin', STRAND_CONFIG_DIR: '/c', ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ATTACH_CONSOLE: '1', electron_enable_logging: '1' }, { packaged: true });
  assert.deepEqual(env, { PATH: '/bin', STRAND_CONFIG_DIR: '/c' });
});

test('serverEnv marks an unpacked build\'s server as dev, and a packaged build\'s never', () => {
  assert.deepEqual(serverEnv({ PATH: '/bin' }, { packaged: false }), { PATH: '/bin', STRAND_DEV: '1' });
  // Started from a dev cockpit's terminal, the installed app must still be the installed app.
  assert.deepEqual(serverEnv({ PATH: '/bin', STRAND_DEV: '1' }, { packaged: true }), { PATH: '/bin' });
});

test('userDataDir stays out of the strand config folder on every OS, case-insensitively', () => {
  for (const appData of ['/home/u/.config', 'C:\\Users\\u\\AppData\\Roaming', '/Users/u/Library/Application Support']) {
    for (const packaged of [true, false]) {
      const p = userDataDir(appData, { packaged });
      const name = p.slice(appData.length + 1);
      assert.ok(p.startsWith(appData));
      assert.notEqual(name.toLowerCase(), 'strand');
      assert.doesNotMatch(name, /[\\/]/);
    }
  }
});

test('an unpacked build has a profile of its own, so it runs beside the installed app', () => {
  assert.equal(userDataDir('/home/u/.config', { packaged: true }), '/home/u/.config/strand-desktop');
  assert.equal(userDataDir('/home/u/.config', { packaged: false }), '/home/u/.config/strand-desktop-dev');
  assert.equal(userDataDir('C:\\Users\\u\\AppData\\Roaming', { packaged: false }), 'C:\\Users\\u\\AppData\\Roaming\\strand-desktop-dev');
});

test('AT-6 STRAND_ELECTRON_PROFILE sets the profile folder, so a demo app has its own single-instance lock', () => {
  const demo = path.resolve('demo', 'profile');
  for (const packaged of [true, false]) assert.equal(userDataDir('/home/u/.config', { packaged, env: { STRAND_ELECTRON_PROFILE: demo } }), demo);
  assert.equal(userDataDir('/home/u/.config', { packaged: true, env: {} }), '/home/u/.config/strand-desktop');
  for (const bad of ['', 'relative/profile', './p']) {
    assert.throws(() => userDataDir('/home/u/.config', { packaged: true, env: { STRAND_ELECTRON_PROFILE: bad } }), /STRAND_ELECTRON_PROFILE must be an absolute path/, bad);
  }
});

test('the error page escapes the reason', () => {
  const html = errorPage('port 4747 is in use <script>alert(1)</script> & more');
  assert.match(html, /port 4747 is in use &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; more/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">/);
});
test('AT-8 the title-bar overlay takes the header colours (--card and --foreground) of each theme', () => {
  const css = readFileSync(new URL('../ui/src/index.css', import.meta.url), 'utf8');
  const light = tokenBlock(css, ':root');
  const dark = { ...light, ...tokenBlock(css, '.dark') };
  const contrast = { ...dark, ...tokenBlock(css, '.contrast') };
  for (const [theme, t] of [['light', light], ['dark', dark], ['contrast', contrast]] as const) {
    assert.deepEqual(titleBarOverlay(theme), { color: toHex(oklchToRgb(t['--card'])), symbolColor: toHex(oklchToRgb(t['--foreground'])), height: 44 }, theme);
  }
});

test('AT-8 nativeTheme follows the choice: System stays system, High contrast is dark', () => {
  assert.equal(nativeThemeSource('system'), 'system');
  assert.equal(nativeThemeSource('light'), 'light');
  assert.equal(nativeThemeSource('dark'), 'dark');
  assert.equal(nativeThemeSource('contrast'), 'dark');
});

test('regionLocale: the region of Windows and macOS, and the date locale of Linux', () => {
  const of = (platform: NodeJS.Platform, system: string, env: NodeJS.ProcessEnv = {}) => regionLocale({ platform, system, env });
  assert.equal(of('win32', 'en-AU', { LANG: 'de_DE.UTF-8' }), 'en-AU', 'a shell variable says nothing on Windows');
  assert.equal(of('darwin', 'en_GB'), 'en-GB');
  assert.equal(of('linux', 'en-US', { LANG: 'en_US.UTF-8', LC_TIME: 'en_GB.UTF-8' }), 'en-GB');
  assert.equal(of('linux', 'en-US', { LANG: 'en_US.UTF-8', LC_TIME: 'en_GB.UTF-8', LC_ALL: 'fr_FR.UTF-8' }), 'fr-FR');
  assert.equal(of('linux', 'en-US', { LC_ALL: '', LC_TIME: '', LANG: 'de_AT@euro' }), 'de-AT');
  for (const c of ['C', 'POSIX', 'C.UTF-8', 'c.utf8']) assert.equal(of('linux', 'en-US', { LC_TIME: c, LANG: 'en_GB.UTF-8' }), undefined, c);
  assert.equal(of('linux', 'en-GB'), 'en-GB', 'with no variable set, what Chromium found');
  for (const bad of ['', 'not a locale', '../..', 'en-GB --flag', 'x'.repeat(80)]) assert.equal(of('win32', bad), undefined, bad);
});
