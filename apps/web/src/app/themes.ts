/* App colour themes. The palettes live in styles.css (:root[data-palette=…]); a custom theme sets
 * the same variables inline on <html>. Each theme sits on a light or dark base (data-theme), which
 * picks shadows, form controls, the dock's theme and the Original page's look. */
import { useEffect, useState } from 'react';
import type { ReaderSettings } from '@reader/shared';
import { useSettings } from '../state/settings';

export type ThemeId = ReaderSettings['theme'];

/** Premade themes; `dark` is the base. 'system' and 'custom' resolve elsewhere. */
export const THEMES: { id: ThemeId; name: string; dark?: boolean }[] = [
  { id: 'system', name: 'Match system' },
  { id: 'light', name: 'Light', dark: false },
  { id: 'dark', name: 'Dark', dark: true },
  { id: 'sepia', name: 'Sepia', dark: false },
  { id: 'contrast', name: 'High contrast', dark: false },
  { id: 'dusk', name: 'Dusk', dark: true },
  { id: 'black', name: 'Black (OLED)', dark: true },
  { id: 'custom', name: 'Custom' },
];

/** The colours a custom theme sets (CSS variables without --); the soft tints follow from these. */
export const THEME_COLORS = [
  ['bg', 'Background'], ['surface', 'Panels'], ['surface-2', 'Bars and fills'], ['border', 'Borders'],
  ['text', 'Text'], ['muted', 'Secondary text'], ['accent', 'Accent'], ['hl-border', 'Highlight'],
  ['paper', 'Page'], ['danger', 'Danger'], ['ok', 'Success'], ['warn', 'Warning'],
] as const;

const sysDarkQuery = () => matchMedia('(prefers-color-scheme: dark)');

export function isDark(r: Pick<ReaderSettings, 'theme' | 'customTheme'>, sysDark = sysDarkQuery().matches): boolean {
  if (r.theme === 'system') return sysDark;
  if (r.theme === 'custom') return r.customTheme.dark;
  return !!THEMES.find((t) => t.id === r.theme)?.dark;
}

/** The colours on screen now, as #rrggbb: the starting point for a custom theme. */
export function currentColors(): Record<string, string> {
  const css = getComputedStyle(document.documentElement);
  const out: Record<string, string> = {};
  for (const [k] of THEME_COLORS) {
    const v = css.getPropertyValue(`--${k}`).trim();
    if (/^#[0-9a-f]{6}$/i.test(v)) out[k] = v;
  }
  return out;
}

/** Applies the theme to <html>; returns whether its base is dark. */
export function useTheme(): boolean {
  const r = useSettings((s) => s.settings.reader);
  const [sysDark, setSysDark] = useState(() => sysDarkQuery().matches);
  useEffect(() => {
    const mq = sysDarkQuery();
    const fn = () => setSysDark(mq.matches);
    mq.addEventListener('change', fn);
    return () => mq.removeEventListener('change', fn);
  }, []);
  const dark = isDark(r, sysDark);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    if (r.theme === 'system' || r.theme === 'custom') delete root.dataset.palette; else root.dataset.palette = r.theme;
    for (const [k] of THEME_COLORS) {
      const v = r.theme === 'custom' ? r.customTheme.colors[k] : undefined;
      if (v) root.style.setProperty(`--${k}`, v); else root.style.removeProperty(`--${k}`);
    }
  }, [dark, r.theme, r.customTheme]);
  return dark;
}
