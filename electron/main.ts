// The Strand desktop app's main process. It runs the cockpit server itself (ADR 0036): it makes the per-launch key,
// listens on 127.0.0.1, sets the key as the session cookie on an in-memory partition, and the window loads the
// server's root with no key in the URL. The key never leaves this process. Terminals run in the session host, which
// outlives the app. Electron runs this file with Node's type stripping.
import { readFileSync, writeFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BrowserWindow, Menu, Notification, app, dialog, ipcMain, nativeTheme, net, session, shell, type MenuItemConstructorOptions } from 'electron';
import { parseTheme, resolveTheme, type ThemeChoice } from '../src/core/theme.ts';
import { buildCtx } from '../src/cli/ctx.ts';
import { newToken } from '../src/cockpit/auth.ts';
import { appServerPort, startAppServer, type AppServer } from '../src/cockpit/app-server.ts';
import {
  cockpitOrigin,
  cookieDetails,
  devUiOrigin,
  errorPage,
  localeArgument,
  nativeThemeSource,
  navigationAllowed,
  permissionAllowed,
  regionLocale,
  serverEnv,
  titleBarOverlay,
  userDataDir,
  windowOpenDecision,
} from './handoff.ts';
import { electronNoticeDir, licencesNavigation, licencesPage, licencesRequestAllowed, readNotices } from './licences.ts';
import { isPageCommand, linkFor, mainCommandAllowed, menuTemplate, unloadPrompt, type Command, type Item, type PageMessage } from './menu.ts';
import { quitOf } from './quit.ts';
import { resolveShellPath } from './shell-env.ts';
import { readyMessage, sha256File, startUpdates, type UpdaterLike, type Updates } from './update.ts';

const APP_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const ICON = path.join(APP_ROOT, 'electron', 'icon.png');
const PLATFORM: 'darwin' | 'win32' | 'linux' = process.platform === 'darwin' || process.platform === 'win32' ? process.platform : 'linux';
/**
 * No OS title bar (ADR 0030): the page's header is the title bar. Windows and Linux draw their window buttons over
 * its right end, in the header's colours: light until the page reports its theme (setTheme); macOS insets its
 * traffic lights.
 * The height matches the header's in ui/src/layout.css.
 */
const TITLE_BAR =
  PLATFORM === 'darwin'
    ? ({ titleBarStyle: 'hiddenInset' } as const)
    : ({ titleBarStyle: 'hidden', titleBarOverlay: titleBarOverlay('light') } as const);

/** Set before the single-instance lock: the lock is per profile folder. False when STRAND_ELECTRON_PROFILE is bad. */
const profileSet = ((): boolean => {
  try {
    app.setPath('userData', userDataDir(app.getPath('appData'), { packaged: app.isPackaged, env: process.env }));
    return true;
  } catch (e) {
    dialog.showErrorBox('Strand', e instanceof Error ? e.message : String(e));
    app.exit(1);
    return false;
  }
})();

let win: BrowserWindow | undefined;
/** The cockpit server this process runs, once it listens. */
let server: AppServer | undefined;
/** The key the window's cookie carries; made once per launch and kept in memory only. */
let key: string | undefined;
/** A development app's Vite origin (STRAND_UI_DEV_URL), which the window loads instead of the server's. */
let devOrigin: string | undefined;
let updates: Updates | undefined;
const quit = quitOf({
  win: () => win,
  closeServer: () => server?.close,
  quit: () => app.quit(),
  exit: () => app.exit(0),
  relaunch: () => {
    // A verified update installs at the end of this quit, and its installer starts the app.
    if (updates?.restartToUpdate()) return;
    // An AppImage's own files are gone once it has ended.
    app.relaunch(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE } : {});
  },
  after: (ms, fn) => {
    const t = setTimeout(fn, ms);
    return () => clearTimeout(t);
  },
  log: (line) => console.error(`strand: ${line}`),
});

function showError(reason: string): void {
  const page = `data:text/html;charset=utf-8,${encodeURIComponent(errorPage(reason))}`;
  (win ?? createWindow()).loadURL(page).catch(() => {});
}

function createWindow(): BrowserWindow {
  const ses = session.fromPartition('strand');
  const w = new BrowserWindow({
    width: 1400,
    height: 900,
    title: 'Strand',
    show: true,
    ...TITLE_BAR,
    // macOS takes the icon from the app bundle.
    ...(PLATFORM === 'darwin' ? {} : { icon: ICON }),
    webPreferences: {
      session: ses,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      // Menu messages to the page, and a fixed set of window actions from it (ADR 0030).
      preload: path.join(APP_ROOT, 'electron', 'preload.cjs'),
      // How the reader writes dates (ADR 0048).
      additionalArguments: localeArgument(regionLocale({ platform: process.platform, system: app.getSystemLocale(), env: process.env })),
    },
  });
  const wc = w.webContents;
  // Each load starts a fresh preload: tell it the states its menu bar shows.
  wc.on('dom-ready', () => {
    if (!app.isPackaged) sendToPage('dev-build');
    if (updateReady) sendToPage('update-ready');
  });
  // A terminal link: an http(s) URL opens in the default browser; the window itself never opens another.
  wc.setWindowOpenHandler(({ url }) => {
    const { action, external } = windowOpenDecision(url);
    if (external !== undefined) shell.openExternal(external).catch((e: unknown) => console.error(`strand: could not open a link: ${String(e)}`));
    return { action };
  });
  const guard = (e: { preventDefault(): void }, url: string) => {
    if (!server || !navigationAllowed(url, server.port, devOrigin)) e.preventDefault();
  };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  wc.on('will-attach-webview', (e) => e.preventDefault());
  // The page's unload guard fires only while an edit is unsaved. 'close' comes before the page's beforeunload, so
  // an unload with no close is a reload, which asks in its own words.
  let closing = false;
  w.on('close', (e) => {
    if (!quit.closing()) return e.preventDefault();
    closing = true;
  });
  wc.on('will-prevent-unload', (e) => {
    const prompt = unloadPrompt({ closing });
    const wasClosing = closing;
    closing = false;
    // Timers can run while the question is open.
    quit.asking();
    const choice = dialog.showMessageBoxSync(w, { type: 'warning', buttons: prompt.buttons, defaultId: 1, cancelId: 1, title: 'Strand', message: prompt.message, detail: prompt.detail });
    quit.answered({ yes: choice === 0, closing: wasClosing });
    if (choice === 0) e.preventDefault();
    else if (wasClosing) updates?.cancelRestart();
  });
  w.on('closed', () => {
    if (win === w) win = undefined;
    quit.closed();
  });
  win = w;
  return w;
}

async function openCockpit(port: number, k: string): Promise<void> {
  const ses = session.fromPartition('strand');
  await ses.cookies.set(cookieDetails(port, k, devOrigin));
  const w = win ?? createWindow();
  await w.loadURL(`${devOrigin ?? cockpitOrigin(port)}/`);
}

const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Start the cockpit server in this process. From a launcher the app has the session's thin PATH; the server and the
 * session host get the login shell's. An unpacked build marks its state as dev (`serverEnv`).
 */
async function startServer(): Promise<void> {
  const shellPath = await resolveShellPath({ platform: process.platform, env: process.env });
  if (shellPath) process.env.PATH = shellPath;
  if (app.isPackaged) delete process.env.STRAND_DEV;
  else process.env.STRAND_DEV = '1';
  const k = newToken();
  try {
    devOrigin = devUiOrigin(process.env, { packaged: app.isPackaged });
    const ctx = buildCtx(process.env);
    server = await startAppServer({
      ctx,
      token: k,
      port: appServerPort(process.env),
      hostRoot: APP_ROOT,
      // Inside Electron, process.execPath is Electron itself: a checkout's host runs under STRAND_NODE or node from
      // PATH, a packaged app's under the Node its host copy carries (ADR 0037).
      hostNode: process.env.STRAND_NODE || (app.isPackaged ? undefined : 'node'),
      hostEnv: serverEnv(process.env, { packaged: app.isPackaged }),
    });
  } catch (e) {
    return showError(`The cockpit server could not start: ${reasonOf(e)}`);
  }
  key = k;
  await openCockpit(server.port, k).catch((e: unknown) => showError(`The window could not open the cockpit: ${reasonOf(e)}`));
}

// Auto-update (ADR 0025): checks GitHub Releases, verifies the download against the GPG-signed SHA256SUMS, and
// installs only on a quit the user starts. Never in a dev run, and never while STRAND_NO_UPDATE is set.
const INSTALL_MARKER = path.join(app.getPath('userData'), 'update-installing.json');

async function setUpUpdates(): Promise<void> {
  if (!app.isPackaged || process.env.STRAND_NO_UPDATE !== undefined) return;
  try {
    const { default: electronUpdater } = await import('electron-updater');
    const updater = electronUpdater.autoUpdater;
    updates = startUpdates({
      isPackaged: app.isPackaged,
      env: process.env,
      deps: {
        updater: updater as unknown as UpdaterLike,
        publicKey: readFileSync(path.join(APP_ROOT, 'RELEASE-KEY.asc'), 'utf8'),
        fetchBytes: async (url) => {
          const r = await net.fetch(url, { redirect: 'follow' });
          if (!r.ok) throw new Error(`HTTP ${r.status} for ${url}`);
          return new Uint8Array(await r.arrayBuffer());
        },
        hashFile: sha256File,
        removeFile: (f) => rm(f, { force: true }),
        log: (l) => process.stderr.write(`strand update: ${l}\n`),
        onVerified: offerUpdate,
        appVersion: app.getVersion(),
        installMarker: {
          read: () => readFile(INSTALL_MARKER, 'utf8').catch((e: NodeJS.ErrnoException) => {
            if (e.code === 'ENOENT') return undefined;
            throw e;
          }),
          write: (t) => writeFileSync(INSTALL_MARKER, t, { mode: 0o600 }),
          remove: () => rm(INSTALL_MARKER, { force: true }),
        },
        clock: {
          setTimeout: (fn, ms) => setTimeout(fn, ms).unref(),
          setInterval: (fn, ms) => setInterval(fn, ms).unref(),
        },
      },
    });
  } catch (e) {
    process.stderr.write(`strand update: not started: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

let updateReady = false;

/** A verified update: say so once, and offer Restart to Update in the menu, which quits through the usual guard. */
function offerUpdate(version: string): void {
  if (Notification.isSupported()) new Notification({ title: 'Strand', body: readyMessage(version) }).show();
  if (updateReady) return;
  updateReady = true;
  setMenu();
  sendToPage('update-ready');
}

function sendToPage(m: PageMessage): void {
  win?.webContents.send('strand:menu', m);
}

/** A window action the page's menu bar asked for: only from the cockpit page in our window, only a listed name. */
function onRun(e: Electron.IpcMainEvent, name: unknown): void {
  if (!win || e.sender !== win.webContents || !server) return;
  if (!navigationAllowed(e.senderFrame?.url ?? '', server.port, devOrigin)) return;
  if (!mainCommandAllowed(name, { packaged: app.isPackaged })) return;
  runCommand(name);
}

/** What each menu command does. Page commands go to the page through the preload; the rest happen here. */
function runCommand(c: Command): void {
  const wc = win?.webContents;
  if (isPageCommand(c)) return wc?.send('strand:menu', c);
  const link = linkFor(c);
  if (link !== undefined) return void shell.openExternal(link).catch((e: unknown) => console.error(`strand: could not open a link: ${String(e)}`));
  switch (c) {
    case 'back':
      if (wc?.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
      return;
    case 'forward':
      if (wc?.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
      return;
    case 'reload':
      return wc?.reload();
    case 'zoom-in':
      return wc?.setZoomLevel(Math.min(wc.getZoomLevel() + 0.5, 5));
    case 'zoom-out':
      return wc?.setZoomLevel(Math.max(wc.getZoomLevel() - 0.5, -3));
    case 'zoom-reset':
      return wc?.setZoomLevel(0);
    case 'fullscreen':
      return win?.setFullScreen(!win.isFullScreen());
    case 'devtools':
      if (!app.isPackaged) wc?.toggleDevTools();
      return;
    case 'about':
      return app.showAboutPanel();
    case 'close':
      return win?.close();
    case 'quit':
      return app.quit();
    case 'restart-to-update':
      if (updates?.restartToUpdate()) app.quit();
      return;
    case 'licences':
      return openLicences();
    case 'theme-system':
    case 'theme-light':
    case 'theme-dark':
    case 'theme-contrast':
      return setTheme(parseTheme(c.slice('theme-'.length)));
  }
}

/** The page's theme choice (ADR 0032); System until the page reports its stored one. */
let theme: ThemeChoice = 'system';

/** Native menus, scrollbars and dialogs follow the choice; the macOS menu ticks it; the title bar matches it. */
function setTheme(t: ThemeChoice): void {
  theme = t;
  nativeTheme.themeSource = nativeThemeSource(t);
  setMenu();
  paintTitleBar();
}

/** Windows and Linux: the window buttons over the header, in its colours. System follows the OS as the page does. */
function paintTitleBar(): void {
  if (PLATFORM === 'darwin' || !win) return;
  const os = { dark: nativeTheme.shouldUseDarkColors, moreContrast: nativeTheme.shouldUseHighContrastColors };
  win.setTitleBarOverlay(titleBarOverlay(resolveTheme(theme, os)));
}

let licencesWin: BrowserWindow | undefined;

const readText = (p: string): string | undefined => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return undefined;
  }
};

/**
 * Help > Licences (ADR 0031): a local page built from the notice files the app carries, in a window of its own
 * with JavaScript off, on a session that fetches nothing but that page and Chromium's notices.
 */
function openLicences(): void {
  if (licencesWin) return licencesWin.focus();
  const electronDir = electronNoticeDir({ packaged: app.isPackaged, execPath: process.execPath, appRoot: APP_ROOT });
  const chromiumUrl = pathToFileURL(path.join(electronDir, 'LICENSES.chromium.html')).href;
  const notices = readNotices({
    appRoot: APP_ROOT,
    electronDir,
    manifest: readText(path.join(APP_ROOT, 'vendor', 'manifest.json')) ?? '{}',
    platform: process.platform,
    versions: { strand: app.getVersion(), electron: process.versions.electron, chromium: process.versions.chrome },
    read: readText,
  });
  const file = path.join(app.getPath('userData'), 'licences.html');
  try {
    writeFileSync(file, licencesPage(notices, { chromiumUrl }));
  } catch (e) {
    return void dialog.showErrorBox('Strand', `The licences page could not be written: ${e instanceof Error ? e.message : String(e)}`);
  }
  const pages = [pathToFileURL(file).href, chromiumUrl];
  const ses = session.fromPartition('strand-licences');
  ses.webRequest.onBeforeRequest((d, cb) => cb({ cancel: !licencesRequestAllowed(d.url, pages) }));
  ses.setPermissionRequestHandler((_wc, _p, cb) => cb(false));
  const w = new BrowserWindow({
    width: 900,
    height: 800,
    title: 'Strand licences',
    ...(PLATFORM === 'darwin' ? {} : { icon: ICON }),
    webPreferences: { session: ses, javascript: false, contextIsolation: true, sandbox: true, nodeIntegration: false, webviewTag: false },
  });
  const wc = w.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    const { external } = licencesNavigation(url, '');
    if (external !== undefined) shell.openExternal(external).catch((e: unknown) => console.error(`strand: could not open a link: ${String(e)}`));
    return { action: 'deny' };
  });
  const guard = (e: { preventDefault(): void }, url: string) => {
    const { allow, external } = licencesNavigation(url, chromiumUrl);
    if (allow) return;
    e.preventDefault();
    if (external !== undefined) shell.openExternal(external).catch((err: unknown) => console.error(`strand: could not open a link: ${String(err)}`));
  };
  wc.on('will-navigate', guard);
  wc.on('will-redirect', guard);
  wc.on('will-attach-webview', (e) => e.preventDefault());
  w.on('closed', () => {
    if (licencesWin === w) licencesWin = undefined;
  });
  licencesWin = w;
  w.loadFile(file).catch((e: unknown) => console.error(`strand: could not open the licences page: ${String(e)}`));
}

function toElectron(items: Item[]): MenuItemConstructorOptions[] {
  return items.map(({ command, submenu, ...rest }) => ({
    ...(rest as MenuItemConstructorOptions),
    ...(command !== undefined ? { click: () => runCommand(command) } : {}),
    ...(submenu ? { submenu: toElectron(submenu) } : {}),
  }));
}

/** The OS menu bar on macOS. Windows and Linux have none: the page draws it (ADR 0030). */
function setMenu(): void {
  if (PLATFORM !== 'darwin') return Menu.setApplicationMenu(null);
  Menu.setApplicationMenu(Menu.buildFromTemplate(toElectron(menuTemplate({ packaged: app.isPackaged, updateReady, theme }))));
}

/** Reopen the cockpit in a new window (macOS keeps the app running with none). */
function reopen(): void {
  if (server && key) void openCockpit(server.port, key);
  else createWindow();
}

if (!profileSet) {
  // The error was shown; the app is exiting.
} else if (!app.requestSingleInstanceLock()) {
  // A second launch: the first instance focuses its window; no second server starts.
  app.quit();
} else {
  app.on('second-instance', () => {
    // A window opened now would have no server.
    if (quit.launchedAgain()) return;
    if (!win) {
      reopen();
      return;
    }
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(() => {
    const ses = session.fromPartition('strand');
    ses.setPermissionRequestHandler((_wc, permission, cb) => cb(permissionAllowed(permission)));
    ses.setPermissionCheckHandler((_wc, permission) => permissionAllowed(permission));
    app.setAboutPanelOptions({
      applicationName: 'Strand',
      applicationVersion: app.getVersion(),
      copyright: '© The Strand Authors',
      ...(PLATFORM === 'darwin' ? {} : { iconPath: ICON }),
    });
    setMenu();
    ipcMain.on('strand:run', onRun);
    // With System chosen, an OS switch to dark or high contrast repaints the title bar as the page restyles.
    nativeTheme.on('updated', paintTitleBar);
    createWindow();
    void startServer();
    void setUpUpdates();
  });

  app.on('activate', () => {
    if (!win && server && !quit.ending()) reopen();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // The server closes before the app exits, so its port is free once the app is gone. Sessions keep running in the
  // host. The order and the limits are in quit.ts.
  app.on('before-quit', (e) => {
    if (!quit.goesOn()) e.preventDefault();
  });

  // The last event of a quit that went ahead: the user's quit, never one of ours. A verified update installs here.
  app.on('quit', (_e, exitCode) => updates?.onQuit(exitCode));
}
