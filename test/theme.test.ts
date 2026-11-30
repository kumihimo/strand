import { test } from 'node:test';
import assert from 'node:assert/strict';
import { THEME_KEY, THEMES, applyTheme, parseTheme, readTheme, resolveTheme, themeClasses, writeTheme } from '../src/core/theme.ts';

const os = (o: Partial<{ dark: boolean; moreContrast: boolean }> = {}) => ({ dark: false, moreContrast: false, ...o });
const memory = (init: Record<string, string> = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
};
const throwing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => {} };

test('AT-1 no stored theme follows the OS: dark mode gives the dark theme, light mode the light one', () => {
  const choice = readTheme(memory());
  assert.equal(choice, 'system');
  assert.equal(resolveTheme(choice, os({ dark: true })), 'dark');
  assert.equal(resolveTheme(choice, os()), 'light');
  assert.deepEqual(themeClasses('dark'), ['dark']);
  assert.deepEqual(themeClasses('light'), []);
});

test('AT-1 an explicit choice wins over the OS', () => {
  assert.equal(resolveTheme('light', os({ dark: true, moreContrast: true })), 'light');
  assert.equal(resolveTheme('dark', os()), 'dark');
  assert.equal(resolveTheme('contrast', os()), 'contrast');
});

test('AT-2 a choice is stored under strand.theme and read back', () => {
  const s = memory();
  for (const t of THEMES) {
    writeTheme(t, s);
    assert.equal(s.m.get(THEME_KEY), t);
    assert.equal(readTheme(s), t);
  }
});

test('AT-3 a bad stored value or a throwing storage falls back to System, and a write that throws is dropped', () => {
  for (const v of ['', 'Dark', 'blue', '{"theme":"dark"}', 'system ', '__proto__']) assert.equal(readTheme(memory({ [THEME_KEY]: v })), 'system');
  assert.equal(readTheme(throwing), 'system');
  assert.equal(readTheme(undefined), 'system');
  assert.doesNotThrow(() => writeTheme('dark', throwing));
  for (const v of [undefined, null, 3, {}, ['dark']]) assert.equal(parseTheme(v), 'system');
});

test('AT-4 System with prefers-contrast: more applies High contrast, in light or dark mode', () => {
  assert.equal(resolveTheme('system', os({ moreContrast: true })), 'contrast');
  assert.equal(resolveTheme('system', os({ moreContrast: true, dark: true })), 'contrast');
});

test('High contrast sets dark too, so the components dark variants apply on its black background', () => {
  assert.deepEqual(themeClasses('contrast'), ['dark', 'contrast']);
});

test('applyTheme sets exactly the classes of the theme and leaves other classes alone', () => {
  const set = new Set(['dark', 'contrast', 'keep']);
  const root = { classList: { toggle: (c: string, on: boolean) => void (on ? set.add(c) : set.delete(c)) } };
  applyTheme(root, 'light');
  assert.deepEqual([...set], ['keep']);
  applyTheme(root, 'contrast');
  assert.deepEqual([...set].sort(), ['contrast', 'dark', 'keep']);
  applyTheme(root, 'dark');
  assert.deepEqual([...set].sort(), ['dark', 'keep']);
});
