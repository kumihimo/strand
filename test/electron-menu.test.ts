import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { localeArgument } from '../electron/handoff.ts';
import { readFileSync } from 'node:fs';
import { COMMANDS, MAIN_COMMANDS, PAGE_COMMANDS, PAGE_MESSAGES, linkFor, mainCommandAllowed, menuTemplate, unloadPrompt, type Item } from '../electron/menu.ts';

// The native menu is macOS only (ADR 0030): Windows and Linux draw the menu bar in the page.
const build = (o: { packaged?: boolean; updateReady?: boolean } = {}) => menuTemplate({ packaged: o.packaged ?? true, updateReady: o.updateReady ?? false });

/** Every item, depth first. */
function walk(items: Item[]): Item[] {
  return items.flatMap((i) => [i, ...walk(i.submenu ?? [])]);
}
const menu = (t: Item[], label: string) => {
  const m = t.find((x) => x.label === label);
  assert.ok(m, `no ${label} menu`);
  return m.submenu ?? [];
};
const labels = (items: Item[]) => items.filter((i) => i.type !== 'separator').map((i) => i.label ?? i.role);
const find = (t: Item[], label: string) => walk(t).find((i) => i.label === label);
const preloadList = (name: string): string[] => {
  const src = readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8');
  const m = new RegExp(`const ${name} = (\\[[^\\]]*\\])`).exec(src);
  assert.ok(m, `preload has a ${name} list`);
  return JSON.parse(m[1].replaceAll("'", '"'));
};

test('AT-2 macOS keeps the native Strand, File, Edit, View, Go, Window and Help menus', () => {
  const t = build();
  assert.deepEqual(t.map((m) => m.label), ['Strand', 'File', 'Edit', 'View', 'Go', 'Window', 'Help']);
  assert.deepEqual(labels(menu(t, 'Strand')), ['about', 'Settings…', 'services', 'hide', 'hideOthers', 'unhide', 'quit']);
  assert.equal(find(t, 'Settings…')?.accelerator, 'Cmd+,');
  assert.deepEqual(labels(menu(t, 'File')), ['New bead…', 'close']);
  assert.equal(t.find((m) => m.label === 'Edit')?.role, 'editMenu', 'Cmd+C, Cmd+V and Cmd+Z need the edit role');
  assert.equal(t.find((m) => m.label === 'Window')?.role, 'windowMenu');
});

test('AT-3 macOS Go has the views on Cmd+1-3, Sessions, Back and Forward; File has New Bead on Cmd+N', () => {
  const t = build();
  const go = menu(t, 'Go');
  assert.deepEqual(labels(go), ['Board', 'Epics', 'Milestones', 'Sessions…', 'Back', 'Forward']);
  assert.deepEqual(
    go.slice(0, 3).map((i) => [i.command, i.accelerator]),
    [['go:board', 'Cmd+1'], ['go:epics', 'Cmd+2'], ['go:milestones', 'Cmd+3']],
  );
  assert.equal(find(t, 'Sessions…')?.accelerator, 'Cmd+Shift+E');
  assert.equal(find(t, 'Back')?.accelerator, 'Cmd+[');
  assert.equal(find(t, 'Forward')?.accelerator, 'Cmd+]');
  assert.deepEqual([find(t, 'New bead…')?.command, find(t, 'New bead…')?.accelerator], ['new-bead', 'Cmd+N']);
  assert.deepEqual([find(t, 'Reload')?.command, find(t, 'Reload')?.accelerator], ['reload', 'Cmd+R']);
});

test('AT-3 every command in the template is in the fixed list; page and main commands are parts of it', () => {
  for (const packaged of [true, false]) {
    for (const updateReady of [true, false]) {
      for (const i of walk(menuTemplate({ packaged, updateReady }))) {
        if (i.command !== undefined) assert.ok((COMMANDS as readonly string[]).includes(i.command), i.command);
        assert.ok(!(i.command && i.role), 'an item has a command or a role, not both');
      }
    }
  }
  for (const c of [...PAGE_COMMANDS, ...MAIN_COMMANDS]) assert.ok((COMMANDS as readonly string[]).includes(c), c);
});

test('AT-3 the preload passes on exactly the page messages and sends exactly the main commands', () => {
  assert.deepEqual(preloadList('ALLOWED'), [...PAGE_MESSAGES]);
  assert.deepEqual(preloadList('RUN'), [...MAIN_COMMANDS]);
  for (const c of PAGE_COMMANDS) assert.ok((PAGE_MESSAGES as readonly string[]).includes(c));
});

test('AT-5 macOS: Restart to update in the Strand menu only once an update is verified', () => {
  assert.equal(find(build(), 'Restart to update'), undefined);
  assert.equal(menu(build({ updateReady: true }), 'Strand').find((i) => i.label === 'Restart to update')?.command, 'restart-to-update');
});

test('AT-6 mainCommandAllowed: only the fixed list, and devtools only when not packaged', () => {
  for (const c of MAIN_COMMANDS) assert.equal(mainCommandAllowed(c, { packaged: false }), true, c);
  for (const c of MAIN_COMMANDS.filter((x) => x !== 'devtools')) assert.equal(mainCommandAllowed(c, { packaged: true }), true, c);
  assert.equal(mainCommandAllowed('devtools', { packaged: true }), false);
  for (const bad of ['new-bead', 'go:board', 'open:repo', 'reload', '', 'ZOOM-IN', 'zoom-in ', 'constructor', '__proto__', 42, null, undefined, { c: 'quit' }, ['quit']]) {
    assert.equal(mainCommandAllowed(bad, { packaged: false }), false, String(bad));
  }
});

test('AT-6 macOS View has Toggle developer tools only when not packaged', () => {
  assert.ok(!walk(build({ packaged: true })).some((i) => i.role === 'toggleDevTools'));
  assert.equal(walk(build({ packaged: false })).find((i) => i.role === 'toggleDevTools')?.accelerator, 'Alt+Cmd+I');
});

test('Help links go to the repo and its issues', () => {
  assert.deepEqual(labels(menu(build(), 'Help')).slice(0, 2), ['Strand on GitHub', 'Report a problem…']);
  assert.equal(linkFor('open:repo'), 'https://github.com/kumihimo/strand');
  assert.equal(linkFor('open:issues'), 'https://github.com/kumihimo/strand/issues/new');
  assert.equal(linkFor('reload'), undefined);
});

test('AT-7 unloadPrompt: the page asks only for an unsaved edit; neither prompt is about a running session', () => {
  const reload = unloadPrompt({ closing: false });
  assert.deepEqual(reload, { message: 'Reload Strand?', detail: 'Unsaved edits are lost.', buttons: ['Reload', 'Cancel'] });
  const close = unloadPrompt({ closing: true });
  assert.deepEqual(close, { message: 'Quit Strand?', detail: 'Unsaved edits are lost. Sessions keep running.', buttons: ['Quit', 'Cancel'] });
});

test('AT-7 the page guards an unload for unsaved text only, never for a live terminal', () => {
  const app = readFileSync(new URL('../ui/src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /useUnloadGuard\(editDirty \|\| pageDirty \|\| newDirty\);/);
  assert.equal(app.match(/useUnloadGuard\(/g)?.length, 1);
});

test('AT-8 Help has Licences on every platform, after the links, carrying the licences command', () => {
  // macOS here; Windows and Linux in test/menubar.test.ts (the in-page menu bar).
  const help = menu(build(), 'Help');
  assert.deepEqual(labels(help).slice(0, 3), ['Strand on GitHub', 'Report a problem…', 'Licences']);
  assert.equal(find(build(), 'Licences')?.command, 'licences');
  assert.ok((COMMANDS as readonly string[]).includes('licences'));
  assert.ok(!(PAGE_COMMANDS as readonly string[]).includes('licences'), 'main opens the window; the page never sees it');
});

test('AT-9 macOS View > Theme has System, Light, Dark and High contrast as radio items, the current one checked', () => {
  for (const theme of ['system', 'light', 'dark', 'contrast'] as const) {
    const t = menuTemplate({ packaged: true, updateReady: false, theme });
    const sub = menu(menu(t, 'View') as Item[], 'Theme');
    assert.deepEqual(labels(sub), ['System', 'Light', 'Dark', 'High contrast']);
    assert.deepEqual(sub.map((i) => i.type), ['radio', 'radio', 'radio', 'radio']);
    assert.deepEqual(sub.map((i) => i.command), ['theme:system', 'theme:light', 'theme:dark', 'theme:contrast']);
    assert.deepEqual(sub.filter((i) => i.checked).map((i) => i.command), [`theme:${theme}`]);
  }
  // Without a theme (before the page said which), System is checked.
  assert.equal(menu(menu(build(), 'View') as Item[], 'Theme').find((i) => i.checked)?.command, 'theme:system');
});

test('AT-9 the macOS theme items are page commands: main passes them to the page, which applies and stores the choice', () => {
  for (const c of ['theme:system', 'theme:light', 'theme:dark', 'theme:contrast']) {
    assert.ok((PAGE_COMMANDS as readonly string[]).includes(c), c);
    assert.ok(preloadList('ALLOWED').includes(c), `the preload passes ${c}`);
  }
});

test('AT-10 main takes exactly the four theme commands from the page and nothing like them', () => {
  for (const c of ['theme-system', 'theme-light', 'theme-dark', 'theme-contrast']) {
    assert.equal(mainCommandAllowed(c, { packaged: true }), true, c);
    assert.ok(preloadList('RUN').includes(c), `the preload sends ${c}`);
  }
  for (const c of ['theme-', 'theme-blue', 'theme-Dark', 'theme:dark', 'theme-dark ', 'theme', 'theme-system\n', ['theme-dark'], { theme: 'dark' }]) {
    assert.equal(mainCommandAllowed(c, { packaged: true }), false, JSON.stringify(c));
  }
});

/** What the preload gives the page, run with this command line. */
function exposed(argv: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const electron = { contextBridge: { exposeInMainWorld: (k: string, v: unknown) => void (out[k] = v) }, ipcRenderer: { on: () => undefined, send: () => undefined } };
  runInNewContext(readFileSync(new URL('../electron/preload.cjs', import.meta.url), 'utf8'), { require: () => electron, process: { argv }, Set });
  return out;
}

test('the preload gives the page the menu bridge and the locale of the region as one string, and nothing else', () => {
  const got = exposed(['electron', '--type=renderer', ...localeArgument('en-AU')]);
  assert.deepEqual(Object.keys(got).sort(), ['strandLocale', 'strandMenu']);
  assert.equal(got.strandLocale, 'en-AU');
  for (const argv of [[], localeArgument(undefined), ['--strand-locale='], ['--strand-locale=<b>x</b>'], [`--strand-locale=${'a'.repeat(99)}`], ['x--strand-locale=en-AU']]) {
    assert.deepEqual(Object.keys(exposed(['electron', ...argv])), ['strandMenu'], argv.join());
  }
});
