// The tray icon that keeps the app at hand once its window is closed (ADR 0059), and whether there is one: a window that
// goes where nobody finds it is worse than an app that ends. No `electron` import, so the tests run it.
import { spawnSync } from 'node:child_process';

/** The appId of the installer, whose shortcut carries it: Windows shows notifications for no other. */
const APP_ID = 'dev.strand.app';
export const appUserModelId = (o: { packaged: boolean; execPath: string }): string => (o.packaged ? APP_ID : o.execPath);

/** The icon's file in `electron/tray/`. Electron finds the `@2x` one beside it. */
export const trayIcon = (platform: NodeJS.Platform): string => (platform === 'darwin' ? 'macTemplate.png' : platform === 'win32' ? 'win.png' : 'linux.png');

/** The output of a command, or undefined when it cannot run, fails or takes too long. */
type Ask = (cmd: string, args: string[]) => string | undefined;

/** The app waits for it at a close, so it is short. */
const ASK_MS = 1_000;
const ask: Ask = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: ASK_MS, stdio: ['ignore', 'pipe', 'ignore'] });
  return r.status === 0 ? r.stdout : undefined;
};

const WATCHER = 'org.kde.StatusNotifierWatcher';
const PROPERTIES = 'org.freedesktop.DBus.Properties.GetAll';
const BUS = 'org.freedesktop.DBus';
const PID_OF = `${BUS}.GetConnectionUnixProcessID`;

/** What a Linux session bus answers to a call with one string, from whichever of the two commands there is. */
const call = (run: Ask, dest: string, at: string, method: string, arg: string): string | undefined =>
  run('dbus-send', ['--session', '--print-reply', `--dest=${dest}`, at, method, `string:${arg}`]) ?? run('gdbus', ['call', '--session', '--dest', dest, '--object-path', at, '--method', method, arg]);

/**
 * What shows the icon of the process `pid`: a panel that has the `icon`, a `panel` without it, or `nothing`. Windows and macOS
 * always show it. A Linux desktop may not, and Electron does not say. Nor does it offer the icon again when no panel was
 * there as it was made, so that a panel is there is not enough: it has to list an icon of ours. Without a clear yes the
 * answer is no.
 */
export function traySeen(platform: NodeJS.Platform, pid: number, run: Ask = ask): 'icon' | 'panel' | 'nothing' {
  if (platform !== 'linux') return 'icon';
  const said = call(run, WATCHER, '/StatusNotifierWatcher', PROPERTIES, WATCHER) ?? '';
  if (!/IsStatusNotifierHostRegistered['"][^\w]+(variant\s+boolean\s+)?true\b/.test(said)) return 'nothing';
  // Each item is a name on the bus, and mostly a path after it. The bus knows the process of a name.
  const list = /RegisteredStatusNotifierItems['"][^[]*\[([^\]]*)\]/.exec(said)?.[1] ?? '';
  const names = new Set([...list.matchAll(/['"](:\d+\.\d+|[A-Za-z_][\w-]*(?:\.[\w-]+)+)/g)].map((m) => m[1]!));
  const ours = (name: string) => Number(/\buint32 (\d+)/.exec(call(run, BUS, '/org/freedesktop/DBus', PID_OF, name) ?? '')?.[1]) === pid;
  return [...names].some(ours) ? 'icon' : 'panel';
}

/** How often `look` runs: a panel can come and go. */
export const LOOK_MS = 30_000;

export type TrayDeps = {
  /** The setting. */
  on: () => boolean;
  make: () => { destroy(): void };
  /** What shows the icon now (`traySeen`). */
  seen: () => ReturnType<typeof traySeen>;
  /** The icon is gone: a window that is hidden has to come back. */
  back: () => void;
  log: (line: string) => void;
};

export function trayOf(d: TrayDeps) {
  let icon: { destroy(): void } | undefined;
  let lost = false;
  const make = () => {
    try {
      icon = d.make();
    } catch (e) {
      d.log(`no tray icon: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const drop = () => {
    icon?.destroy();
    icon = undefined;
  };
  return {
    /** Have the icon that the setting asks for. */
    sync(): void {
      if (d.on() === (icon !== undefined)) return;
      if (!icon) return make();
      drop();
      d.back();
    },
    /** Whether the app can be found again without its window. */
    holds: (): boolean => d.on() && icon !== undefined && d.seen() === 'icon',
    /** Now and then: a panel that came later gets the icon, and a hidden window whose icon stays away comes back. */
    look(): void {
      if (!d.on() || !icon) return;
      const seen = d.seen();
      if (seen === 'panel') {
        drop();
        make();
      }
      // A panel that starts again is away for a moment.
      if (seen !== 'icon' && lost) d.back();
      lost = seen !== 'icon';
    },
  };
}

/** The menu of the icon. No command: open the window. Undefined: a line between. */
export const trayMenu = (updateReady: boolean): ({ label: string; command?: 'restart-to-update' | 'quit' } | undefined)[] => [
  { label: 'Open Strand' },
  undefined,
  ...(updateReady ? [{ label: 'Restart to Update', command: 'restart-to-update' as const }] : []),
  { label: 'Quit Strand', command: 'quit' },
];

/** Said once, at the first close: a dialog, since it has to be seen where notifications are off too. */
export function firstClose(platform: NodeJS.Platform): { message: string; detail: string; buttons: string[] } {
  const place = platform === 'darwin' ? 'menu bar' : 'tray';
  return {
    message: `Strand stays in the ${place}`,
    detail: `It tells you when a bead needs you. Open it again from its icon in the ${place}, or choose Quit there. You can turn this off in Settings.`,
    buttons: ['OK', 'Quit Strand'],
  };
}
