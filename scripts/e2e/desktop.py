"""A stand-in Linux desktop for scripts/e2e/notify.ts, on a session bus of its own: it takes notifications and tray icons,
and says each as a line of JSON. Lines on stdin act for the user: `press <id>`, `icon`, `menu <label>`, `panel on|off` (it shows
icons or not), `watcher on|off` (it is there at all)."""
import json, os, sys
import dbus, dbus.service
from dbus.mainloop.glib import DBusGMainLoop
from gi.repository import GLib

DBusGMainLoop(set_as_default=True)
bus = dbus.SessionBus()
items = []
panel = True
WATCHER = 'org.kde.StatusNotifierWatcher'


def say(**what):
    print(json.dumps(what), flush=True)


class Notifications(dbus.service.Object):
    last = 0
    I = 'org.freedesktop.Notifications'

    @dbus.service.method(I, in_signature='susssasa{sv}i', out_signature='u')
    def Notify(self, app, replaces, icon, title, body, actions, hints, timeout):
        self.last += 1
        say(notification=self.last, title=str(title), body=str(body), actions=[str(a) for a in actions])
        return self.last

    @dbus.service.method(I, in_signature='u')
    def CloseNotification(self, n):
        say(closed=int(n))

    @dbus.service.method(I, out_signature='as')
    def GetCapabilities(self):
        return ['actions', 'body', 'body-markup']

    @dbus.service.method(I, out_signature='ssss')
    def GetServerInformation(self):
        return ('stand-in', 'strand', '1', '1.2')

    @dbus.service.signal(I, signature='us')
    def ActionInvoked(self, n, key):
        pass


class Watcher(dbus.service.Object):
    @dbus.service.method(WATCHER, in_signature='s', sender_keyword='sender')
    def RegisterStatusNotifierItem(self, service, sender=None):
        path = service if service.startswith('/') else '/StatusNotifierItem'
        items.append((sender, path))
        say(icon=True)

    @dbus.service.method(WATCHER, in_signature='s')
    def RegisterStatusNotifierHost(self, service):
        pass

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='ss', out_signature='v')
    def Get(self, interface, name):
        return self.GetAll(interface)[name]

    @dbus.service.method('org.freedesktop.DBus.Properties', in_signature='s', out_signature='a{sv}')
    def GetAll(self, interface):
        return {'IsStatusNotifierHostRegistered': dbus.Boolean(panel), 'ProtocolVersion': dbus.Int32(0), 'RegisteredStatusNotifierItems': dbus.Array([s + p for s, p in items], 's')}


def menu(label):
    sender, path = items[-1]
    at = bus.get_object(sender, path).Get('org.kde.StatusNotifierItem', 'Menu', dbus_interface='org.freedesktop.DBus.Properties')
    m = dbus.Interface(bus.get_object(sender, at), 'com.canonical.dbusmenu')
    _, (_, _, children) = m.GetLayout(0, -1, dbus.Array([], 's'))
    labels = {str(c[1].get('label', '')).replace('_', ''): c[0] for c in children}
    say(menu=[k for k in labels if k])
    if label in labels:
        m.Event(labels[label], 'clicked', dbus.String(''), dbus.UInt32(0), ignore_reply=True)


def line(source, _):
    global panel
    text = source.readline()
    if not text:
        os._exit(0)
    what, _, arg = text.strip().partition(' ')
    try:
        if what == 'press':
            notifications.ActionInvoked(int(arg), 'default')
        elif what == 'icon':
            sender, path = items[-1]
            bus.get_object(sender, path).Activate(0, 0, dbus_interface='org.kde.StatusNotifierItem', ignore_reply=True)
        elif what == 'menu':
            menu(arg)
        elif what == 'panel':
            panel = arg == 'on'
            say(panel=panel)
        elif what == 'watcher':
            items.clear()
            if arg == 'on':
                bus.request_name(WATCHER)
            else:
                bus.release_name(WATCHER)
            say(watcher=arg == 'on')
    except Exception as e:
        say(error=str(e))
    return True


def gone(name, old, new):
    if not new:
        items[:] = [i for i in items if i[0] != name]


bus.add_signal_receiver(gone, 'NameOwnerChanged', 'org.freedesktop.DBus')
names = [dbus.service.BusName(n, bus) for n in ('org.freedesktop.Notifications', WATCHER)]
notifications = Notifications(bus, '/org/freedesktop/Notifications')
watcher = Watcher(bus, '/StatusNotifierWatcher')
GLib.io_add_watch(sys.stdin, GLib.IO_IN | GLib.IO_HUP, line)
say(ready=True)
GLib.MainLoop().run()
