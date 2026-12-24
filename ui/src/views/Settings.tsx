import { useCallback, useEffect, useRef, useState } from 'react';
import { THEMES, THEME_NAMES, type ThemeChoice } from '../../../src/core/theme.ts';
import { BranchChoice, useBranches } from '../components/BranchChoice.tsx';
import { Loading, Notice } from '../components/Notice.tsx';
import { SettingField, TextFields, ToggleField } from '../components/SettingField.tsx';
import { Card, CardContent } from '../components/ui/card.tsx';
import { FieldGroup } from '../components/ui/field.tsx';
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from '../components/ui/sidebar.tsx';
import { PLACE } from '../lib/look.ts';
import { sectionHref } from '../lib/route.ts';
import { FOLDERS, SETTINGS_SECTIONS, fileText, type SettingsSection } from '../lib/settings.ts';
import { useDirty } from '../useDirty.ts';
import { useCurrentRoute } from '../useRoute.ts';
import { useSettings, type SettingsStore } from '../useSettings.ts';
import { useTools } from '../useTools.ts';
import { SetupView } from './Setup.tsx';

type P = {
  section?: SettingsSection;
  theme: ThemeChoice;
  onTheme: (t: ThemeChoice) => void;
  onError: (e: unknown) => void;
  onDirty: (dirty: boolean) => void;
};

const PATHS = SETTINGS_SECTIONS.find((s) => s.id === 'tools')!.keys;

/** The sections in a list at the side, or above in a narrow page, and the one in the address beside it. */
export function SettingsView({ section = SETTINGS_SECTIONS[0].id, theme, onTheme, onError, onDirty }: P) {
  const route = useCurrentRoute();
  const store = useSettings(onError);
  const { current, unread, saved, save, read, touched } = store;
  // Here, not in their section: an install goes on, and a pick stays, while another section shows.
  const tools = useTools(onError);
  const { setup, refresh } = tools;
  const branches = useBranches(
    current?.fields.find((f) => f.key === 'branches'),
    tools,
    store,
    async (v) => {
      if (!(await save({ branches: v }))) throw new Error('not saved');
      refresh();
    },
    onError,
  );
  // An install saves the path of its tool.
  useEffect(() => {
    if (setup) read();
  }, [setup, read]);
  // Another path of a tool: the list says which program it is now.
  useEffect(() => {
    if (PATHS.some((k) => saved.includes(k))) refresh();
  }, [saved, refresh]);
  // Asked in two sections, so it is not one of the fields that go with theirs.
  useEffect(() => () => touched('branches'), [section, touched]);

  // Another section starts at its top. Focus stays on the link that was pressed; when what had it is gone, it goes to the heading.
  const heading = useRef<HTMLHeadingElement>(null);
  const was = useRef(section);
  useEffect(() => {
    if (was.current === section) return;
    was.current = section;
    heading.current?.closest('main')?.scrollTo({ top: 0, behavior: 'instant' });
    if (document.activeElement === document.body) heading.current?.focus({ preventScroll: true });
  }, [section]);

  const { title, keys } = SETTINGS_SECTIONS.find((s) => s.id === section)!;
  const choice = branches && <BranchChoice branches={branches} store={store} />;
  return (
    <section aria-label="Settings" aria-busy={!current && !unread} className="@container max-w-4xl">
      <h2 className="text-lg font-semibold">Settings</h2>
      <p className="mb-4 text-muted-foreground">Choices save as you make them. Text saves with its Save button.</p>
      <div className="grid grid-cols-[minmax(0,1fr)] gap-x-8 gap-y-4 @min-[44rem]:grid-cols-[12rem_minmax(0,1fr)]">
        <nav aria-label="Sections of Settings" className="self-start @min-[44rem]:sticky @min-[44rem]:top-0">
          <SidebarMenu className="flex-row flex-wrap gap-1 @min-[44rem]:flex-col">
            {SETTINGS_SECTIONS.map((s) => (
              <SidebarMenuItem key={s.id}>
                <SidebarMenuButton asChild isActive={s.id === section} className={PLACE}>
                  <a href={sectionHref(route, s.id)} aria-current={s.id === section ? 'page' : undefined}>{s.title}</a>
                </SidebarMenuButton>
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </nav>
        <section aria-label={title}>
          <h3 ref={heading} tabIndex={-1} className="mb-3 text-base font-semibold outline-none">{title}</h3>
          {section === 'appearance' && (
            <Card>
              <CardContent>
                <FieldGroup>
                  <ToggleField label="Theme" options={THEMES.map((value) => ({ value, name: THEME_NAMES[value] }))} value={theme} onPick={(v) => onTheme(v as ThemeChoice)} />
                </FieldGroup>
              </CardContent>
            </Card>
          )}
          {section === 'tools' && <SetupView tools={tools} branches={branches} choice={choice} />}
          {keys.length > 0 && unread && <Notice kind="error" className="mt-0 mb-3">{unread}</Notice>}
          {keys.length > 0 && !current && !unread && <Loading />}
          {keys.length > 0 && current && <Fields key={section} keys={keys} store={store} choice={choice} onDirty={onDirty} />}
          {section === 'notifications' && <p className="mt-3 text-muted-foreground">Notifications show the bead's id and title. All are on by default.</p>}
          {section === 'workspace' && current && <p className="mt-3 wrap-anywhere text-muted-foreground">Settings are saved in {current.path}.</p>}
        </section>
      </div>
    </section>
  );
}

/** The settings of one section, and the text typed in them. It goes with the section, which asks first. */
function Fields({ keys, store, choice, onDirty }: { keys: readonly string[]; store: SettingsStore; choice: React.ReactNode; onDirty: (dirty: boolean) => void }) {
  const { fields, giteaToken } = store.current!;
  const [typed, setTyped] = useState<Record<string, string | undefined>>({});
  const type = useCallback((key: string, text: string | undefined) => setTyped((t) => ({ ...t, [key]: text })), []);
  const shown = keys.flatMap((k) => fields.find((f) => f.key === k) ?? []);
  const folders = shown.filter((f) => FOLDERS.includes(f.key));
  useDirty(shown.some((f) => typed[f.key] !== undefined && typed[f.key] !== fileText(f)), onDirty);
  // What was said about a field is not true of the section when it is opened again.
  const { touched } = store;
  useEffect(() => () => keys.forEach(touched), [keys, touched]);
  return (
    <Card>
      <CardContent>
        <FieldGroup>
          {folders.length > 0 && <TextFields fields={folders} store={store} typed={typed} onType={type} />}
          {shown.filter((f) => !folders.includes(f)).map((f) => (f.key === 'branches' ? <div key={f.key} data-setting={f.key}>{choice}</div> : <SettingField key={f.key} f={f} store={store} giteaToken={giteaToken} typed={typed[f.key]} onType={(text) => type(f.key, text)} />))}
        </FieldGroup>
      </CardContent>
    </Card>
  );
}
