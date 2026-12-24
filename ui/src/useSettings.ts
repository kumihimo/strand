import { useCallback, useEffect, useRef, useState } from 'react';
import { getSettings, saveSettings, type Settings } from './api.ts';
import { notifyChanged } from './changes.ts';
import { ApiError, messageOf } from './lib/errors.ts';
import { CHOICE_NAMES } from './lib/settings.ts';
import { guardWhile } from './useUnloadGuard.ts';
import { sentence } from '../../src/core/names.ts';

const without = <T,>(all: Record<string, T>, keys: readonly string[]): Record<string, T> => Object.fromEntries(Object.entries(all).filter(([k]) => !keys.includes(k)));

export type SettingsStore = {
  current?: Settings;
  /** Why the settings cannot be read. `current` is then what they were. */
  unread?: string;
  /** What is being saved, by setting: a control shows it at once. */
  saving: Readonly<Record<string, string>>;
  /** Why the last save of a setting was refused. */
  errors: Readonly<Record<string, string>>;
  /** The settings that were saved last. */
  saved: readonly string[];
  /** The model ids without a name that were in use while the page is open. */
  models: readonly string[];
  /** Save `values` together, and show `shown` meanwhile. True when they were saved. */
  save: (values: Readonly<Record<string, string | number>>, shown?: Readonly<Record<string, string>>) => Promise<boolean>;
  /** The text of a field was changed: what was said about it is no longer true. */
  touched: (key: string) => void;
  /** Read the file again: something else changed it. */
  read: () => void;
};

/** One request after the other, in the order they were made, also when the page is left and opened again. */
let queue: Promise<unknown> = Promise.resolve();
function next<T>(job: () => Promise<T>): Promise<T> {
  const p = queue.then(job);
  queue = p.catch(() => undefined);
  return p;
}

/**
 * The settings of config.json, each choice saved by itself. Reads and saves go one after the other, so the last press
 * wins and no old answer comes after a new one. When a save fails its control goes back to what is saved. The error shows
 * at the setting, or in the banner once that is no longer on the page.
 */
export function useSettings(onError: (e: unknown) => void): SettingsStore {
  const [current, setCurrent] = useState<Settings>();
  const [unread, setUnread] = useState<string>();
  const [saving, setSaving] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [saved, setSaved] = useState<readonly string[]>([]);
  const [models, setModels] = useState<readonly string[]>([]);
  const last = useRef(new Map<string, number>());

  const got = useCallback((s: Settings) => {
    setCurrent(s);
    setUnread(undefined);
    const model = s.fields.find((f) => f.key === 'claudeModel')?.file;
    if (typeof model === 'string' && model && !Object.hasOwn(CHOICE_NAMES.claudeModel!, model)) setModels((m) => (m.includes(model) ? m : [...m, model]));
  }, []);

  const read = useCallback(() => {
    next(getSettings).then(got, (e) => setUnread(messageOf(e)));
  }, [got]);
  // The file may have been changed while the window was in the background.
  useEffect(() => {
    read();
    addEventListener('focus', read);
    return () => removeEventListener('focus', read);
  }, [read]);

  const touched = useCallback((key: string) => {
    setErrors((e) => without(e, [key]));
    setSaved((s) => (s.includes(key) ? s.filter((k) => k !== key) : s));
  }, []);

  const save = useCallback(
    async (values: Readonly<Record<string, string | number>>, shown?: Readonly<Record<string, string>>) => {
      const keys = Object.keys(values);
      const turns = new Map(keys.map((k) => [k, (last.current.get(k) ?? 0) + 1]));
      for (const [k, turn] of turns) last.current.set(k, turn);
      setSaving((s) => ({ ...s, ...(shown ?? Object.fromEntries(keys.map((k) => [k, String(values[k])]))) }));
      setErrors((e) => without(e, keys));
      setSaved([]);
      let why: Record<string, string> | undefined;
      try {
        const work = next(() => saveSettings(values));
        guardWhile(work);
        got(await work);
        notifyChanged();
      } catch (e) {
        const fields = e instanceof ApiError ? e.fields : undefined;
        const named = keys.filter((k) => fields?.[k]);
        why = named.length ? Object.fromEntries(named.map((k) => [k, sentence(fields![k]!)])) : { [keys[0]!]: sentence(messageOf(e)) };
        // With no answer it may have been saved after all.
        read();
      }
      // A newer press of the same control says how it went itself.
      const ours = keys.filter((k) => last.current.get(k) === turns.get(k));
      setSaving((s) => without(s, ours));
      if (!why) setSaved((s) => [...s, ...ours]);
      else
        for (const [k, text] of Object.entries(why)) {
          if (!ours.includes(k)) continue;
          if (document.querySelector(`[data-setting="${CSS.escape(k)}"]`)) setErrors((e) => ({ ...e, [k]: text }));
          else onError(new Error(`A setting was not saved. ${text}`));
        }
      return !why;
    },
    [got, onError, read],
  );

  return { current, unread, saving, errors, saved, models, save, touched, read };
}
