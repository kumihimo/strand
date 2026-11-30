import type { MenuAction, MenuDef, MenuEntry, MenuId } from '../lib/menubar.ts';
import {
  Menubar,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarRadioGroup,
  MenubarRadioItem,
  MenubarSeparator,
  MenubarShortcut,
  MenubarSub,
  MenubarSubContent,
  MenubarSubTrigger,
  MenubarTrigger,
} from './ui/menubar.tsx';

type P = {
  menus: MenuDef[];
  /** The open menu, '' for none: Alt+F and the like open one from the keyboard. */
  open: MenuId | '';
  onOpenChange: (id: MenuId | '') => void;
  onAction: (a: MenuAction) => void;
  /** The checked item of a radio submenu (View > Theme). */
  selected?: MenuAction;
};

function Entry({ e, i, onAction, selected }: { e: MenuEntry; i: number; onAction: P['onAction']; selected: P['selected'] }) {
  if (e === 'separator') return <MenubarSeparator key={`sep-${i}`} />;
  if ('choices' in e) {
    return (
      <MenubarSub>
        <MenubarSubTrigger>{e.label}</MenubarSubTrigger>
        <MenubarSubContent>
          <MenubarRadioGroup value={selected ?? ''} onValueChange={(v) => onAction(v as MenuAction)}>
            {e.choices.map((c) => (
              <MenubarRadioItem key={c.action} value={c.action}>
                {c.label}
              </MenubarRadioItem>
            ))}
          </MenubarRadioGroup>
        </MenubarSubContent>
      </MenubarSub>
    );
  }
  return (
    <MenubarItem onSelect={() => onAction(e.action)}>
      {e.label}
      {e.shortcut && <MenubarShortcut>{e.shortcut}</MenubarShortcut>}
    </MenubarItem>
  );
}

/** File, View, Go and Help in the header (ADR 0030). Radix gives it the menu keys, Escape and outside click. */
export function AppMenubar({ menus, open, onOpenChange, onAction, selected }: P) {
  if (menus.length === 0) return null;
  return (
    <Menubar value={open} onValueChange={(v) => onOpenChange(v as MenuId | '')} className="h-auto gap-0 border-0 bg-transparent p-0 shadow-none" aria-label="Menu">
      {menus.map((m) => (
        <MenubarMenu key={m.id} value={m.id}>
          <MenubarTrigger className="px-2 py-1 font-normal">{m.label}</MenubarTrigger>
          <MenubarContent align="start" className="min-w-56">
            {m.items.map((e, i) => (
              <Entry key={e === 'separator' ? `sep-${i}` : 'choices' in e ? e.label : e.action} e={e} i={i} onAction={onAction} selected={selected} />
            ))}
          </MenubarContent>
        </MenubarMenu>
      ))}
    </Menubar>
  );
}
