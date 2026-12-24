// Closing the window to the tray, and never to nowhere (electron/tray.ts, ADR 0059).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '../src/cockpit/server.ts';
import { appUserModelId, firstClose, trayIcon, trayMenu, trayOf, traySeen } from '../electron/tray.ts';

const build = (JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')) as { build: { appId: string; files: string[] } }).build;

type Seen = ReturnType<typeof traySeen>;

function rig(o: { on?: boolean; makes?: boolean; seen?: Seen } = {}) {
  const w = { on: o.on ?? true, makes: o.makes ?? true, seen: o.seen ?? ('icon' as Seen), icons: 0, made: 0, back: 0, log: [] as string[] };
  const tray = trayOf({
    on: () => w.on,
    make: () => {
      if (!w.makes) throw new Error('no tray here');
      w.icons++;
      w.made++;
      return { destroy: () => void w.icons-- };
    },
    seen: () => w.seen,
    back: () => void w.back++,
    log: (l) => w.log.push(l),
  });
  return { w, tray };
}

test('AT-2 with an icon that shows, a close keeps the app; before there is one it does not', () => {
  const { w, tray } = rig();
  assert.equal(tray.holds(), false);
  tray.sync();
  tray.sync();
  assert.deepEqual([tray.holds(), w.icons], [true, 1]);
});

test('AT-6 where the system has no tray the window closes as before', () => {
  const none = rig({ makes: false });
  none.tray.sync();
  assert.deepEqual([none.tray.holds(), none.w.log], [false, ['no tray icon: no tray here']]);
  for (const seen of ['panel', 'nothing'] as const) {
    const unseen = rig();
    unseen.tray.sync();
    unseen.w.seen = seen;
    assert.equal(unseen.tray.holds(), false, seen);
  }
});

test('AT-6 a panel that comes after the app gets the icon anew, once', () => {
  const { w, tray } = rig({ seen: 'nothing' });
  tray.sync();
  tray.look();
  assert.equal(w.made, 1, 'nothing to show it');
  w.seen = 'panel';
  tray.look();
  assert.deepEqual([w.made, w.icons], [2, 1]);
  w.seen = 'icon';
  tray.look();
  assert.deepEqual([w.made, tray.holds()], [2, true]);
});

test('AT-6 the window comes back when its icon is gone for two looks, not when the panel only starts again', () => {
  const { w, tray } = rig();
  tray.sync();
  for (const seen of ['nothing', 'icon', 'nothing'] as const) {
    w.seen = seen;
    tray.look();
  }
  assert.equal(w.back, 0);
  tray.look();
  assert.equal(w.back, 1);
  w.on = false;
  tray.look();
  assert.equal(w.back, 1, 'the switch is off');
});

test('AT-5 the switch works at once: off takes the icon away and says so, on brings it back', () => {
  const { w, tray } = rig();
  tray.sync();
  w.on = false;
  assert.equal(tray.holds(), false);
  tray.sync();
  tray.sync();
  assert.deepEqual([w.icons, w.back], [0, 1]);
  w.on = true;
  tray.sync();
  assert.deepEqual([w.icons, tray.holds()], [1, true]);
});

test('AT-6 Windows and macOS always show the icon; Linux only when a panel lists ours', () => {
  const never = () => assert.fail('nothing to ask');
  assert.deepEqual([traySeen('win32', 7, never), traySeen('darwin', 7, never)], ['icon', 'icon']);
  /** A session bus with these processes on it, asked by either command. */
  const linux = (o: { panel?: boolean; items?: string[]; pids?: Record<string, number>; gdbus?: boolean }) => {
    const asked: string[] = [];
    const seen = traySeen('linux', 7, (cmd, args) => {
      asked.push(cmd);
      if ((cmd === 'gdbus') !== (o.gdbus ?? false)) return undefined;
      const all = args.join(' ');
      if (all.includes('GetConnectionUnixProcessID')) {
        const pid = o.pids?.[args.at(-1)!.replace(/^string:/, '')];
        return pid === undefined ? undefined : o.gdbus ? `(uint32 ${pid},)\n` : `method return time=1.7 sender=org.freedesktop.DBus -> destination=:1.9\n   uint32 ${pid}\n`;
      }
      assert.match(all, /org\.kde\.StatusNotifierWatcher/);
      if (o.panel === undefined) return undefined;
      const items = o.items ?? [];
      return o.gdbus
        ? `({'IsStatusNotifierHostRegistered': <${o.panel}>, 'RegisteredStatusNotifierItems': <${items.length ? `[${items.map((i) => `'${i}'`).join(', ')}]` : '@as []'}>, 'ProtocolVersion': <0>},)\n`
        : `method return sender=:1.3\n   array [\n      dict entry(\n         string "IsStatusNotifierHostRegistered"\n         variant             boolean ${o.panel}\n      )\n      dict entry(\n         string "RegisteredStatusNotifierItems"\n         variant             array [\n${items.map((i) => `               string "${i}"\n`).join('')}            ]\n      )\n      dict entry(\n         string "ProtocolVersion"\n         variant             int32 0\n      )\n   ]\n`;
    });
    return { seen, asked };
  };
  const pids = { ':1.5': 3, ':1.42': 7, 'org.kde.StatusNotifierItem-3-1': 3, 'org.kde.StatusNotifierItem-7-1': 7 };
  for (const gdbus of [false, true]) {
    const seen = (o: Parameters<typeof linux>[0]) => linux({ gdbus, pids, ...o }).seen;
    assert.equal(seen({ panel: true, items: [':1.5/StatusNotifierItem', ':1.42/StatusNotifierItem'] }), 'icon');
    assert.equal(seen({ panel: true, items: ['org.kde.StatusNotifierItem-7-1'] }), 'icon', 'by a name of its own');
    assert.equal(seen({ panel: true, items: [':1.42@/StatusNotifierItem'] }), 'icon');
    assert.equal(seen({ panel: true, items: [':1.5/StatusNotifierItem', 'org.kde.StatusNotifierItem-3-1/StatusNotifierItem', ':1.99/gone'] }), 'panel');
    assert.equal(seen({ panel: true }), 'panel');
    assert.equal(seen({ panel: false, items: [':1.42/StatusNotifierItem'] }), 'nothing');
    assert.equal(seen({}), 'nothing', 'nobody answers');
  }
  assert.ok(linux({ gdbus: true, panel: true }).asked.includes('dbus-send'), 'dbus-send first');
});

test('AT-2 the menu of the icon opens and quits, and restarts to an update once one is ready', () => {
  const labels = (ready: boolean) => trayMenu(ready).map((i) => i?.label);
  assert.deepEqual(labels(false), ['Open Strand', undefined, 'Quit Strand']);
  assert.deepEqual(labels(true), ['Open Strand', undefined, 'Restart to update', 'Quit Strand']);
  assert.deepEqual(trayMenu(true).flatMap((i) => i?.command ?? []), ['restart-to-update', 'quit']);
});

test('AT-6 each platform has its icons, and they are in the package', () => {
  for (const [platform, more] of [['win32', ['win@1.5x.png', 'win@2x.png']], ['darwin', ['macTemplate@2x.png']], ['linux', []]] as const)
    for (const f of [trayIcon(platform), ...more]) assert.ok(existsSync(join(REPO_ROOT, 'electron', 'tray', f)), f);
  // macOS tints an image with this ending for a light or a dark menu bar.
  assert.match(trayIcon('darwin'), /Template\.png$/);
  assert.ok(build.files.includes('electron/tray/*.png'));
});

test('AT-6 Windows shows notifications only for the id of the installed shortcut', () => {
  assert.equal(appUserModelId({ packaged: true, execPath: 'x' }), build.appId);
  assert.equal(appUserModelId({ packaged: false, execPath: 'C:\\electron.exe' }), 'C:\\electron.exe');
});

test('AT-2 the first close says where the app went and how to quit, and offers it', () => {
  assert.match(firstClose('win32').detail, /quit it from its icon.*Settings/s);
  assert.match(firstClose('darwin').message, /menu bar/);
  assert.deepEqual(firstClose('linux').buttons, ['OK', 'Quit Strand']);
});
