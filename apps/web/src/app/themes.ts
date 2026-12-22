/* App colour themes. The palettes live in styles.css ([data-palette=…], one per premade theme);
 * a custom theme sits on the light or dark palette and sets its own colours inline on <html>.
 * The base (data-theme) picks shadows, form controls, the dock's theme and the Original page's look. */
import { useEffect, useState } from 'react';
import { create } from 'zustand';
import type { CustomTheme, ReaderSettings } from '@reader/shared';
import { useSettings } from '../state/settings';

type ThemeSettings = Pick<ReaderSettings, 'theme' | 'customThemes'>;

/** Premade themes; `dark` is the base. 'system' resolves to light or dark. */
export const THEMES: { id: string; name: string; dark?: boolean }[] = [
  { id: 'system', name: 'Match system' },
  { id: 'light', name: 'Light', dark: false },
  { id: 'dark', name: 'Dark', dark: true },
  { id: 'sepia', name: 'Sepia', dark: false },
  { id: 'contrast', name: 'High contrast', dark: false },
  { id: 'dusk', name: 'Dusk', dark: true },
  { id: 'black', name: 'Black (OLED)', dark: true },
];
/** The premade themes that have a palette of their own. */
export const PALETTES = THEMES.filter((t) => t.id !== 'system');

/** The colours a custom theme sets (CSS variables without --); the soft tints follow from these. */
export const THEME_COLORS = [
  ['bg', 'Background'], ['surface', 'Panels'], ['surface-2', 'Bars and fills'], ['border', 'Borders'],
  ['text', 'Text'], ['muted', 'Secondary text'], ['accent', 'Accent'], ['hl-border', 'Highlight'],
  ['paper', 'Page'], ['danger', 'Danger'], ['ok', 'Success'], ['warn', 'Warning'],
] as const;

const sysDarkQuery = () => matchMedia('(prefers-color-scheme: dark)');

export const customById = (r: ThemeSettings, id = r.theme): CustomTheme | undefined => r.customThemes.find((t) => t.id === id);

export function isDark(r: ThemeSettings, sysDark = sysDarkQuery().matches): boolean {
  const custom = customById(r);
  if (custom) return custom.dark;
  if (r.theme === 'system') return sysDark;
  return !!THEMES.find((t) => t.id === r.theme)?.dark;
}

/** The palette on <html>: a premade theme's own, or the base under a custom theme or 'system'. */
function paletteOf(r: ThemeSettings, dark: boolean): string {
  return PALETTES.some((t) => t.id === r.theme) ? r.theme : dark ? 'dark' : 'light';
}

/** A premade palette's colours, as #rrggbb, read from the stylesheet without applying it. */
export function paletteColors(id: string): Record<string, string> {
  const probe = document.createElement('div');
  probe.dataset.palette = id;
  probe.hidden = true;
  document.body.append(probe);
  const css = getComputedStyle(probe);
  const out: Record<string, string> = {};
  for (const [k] of THEME_COLORS) out[k] = css.getPropertyValue(`--${k}`).trim();
  probe.remove();
  return out;
}

/** Every colour of a custom theme: its own, the rest from its base. */
export const customColors = (t: CustomTheme) => ({ ...paletteColors(t.dark ? 'dark' : 'light'), ...t.colors });

/** WCAG relative luminance of #rrggbb. */
const luminance = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
  .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
/** The text colour on an accent fill: white where it reads well, else near-black. */
export const onAccent = (accent: string) => (contrast('#ffffff', accent) >= 4.5 ? '#ffffff' : '#160c0a');

/** Applies the theme to <html>; returns whether its base is dark. */
export function useTheme(): boolean {
  const theme = useSettings((s) => s.settings.reader.theme);
  const customThemes = useSettings((s) => s.settings.reader.customThemes);
  const [sysDark, setSysDark] = useState(() => sysDarkQuery().matches);
  useEffect(() => {
    const mq = sysDarkQuery();
    const fn = () => setSysDark(mq.matches);
    mq.addEventListener('change', fn);
    return () => mq.removeEventListener('change', fn);
  }, []);
  const r = { theme, customThemes };
  const dark = isDark(r, sysDark);
  const custom = customById(r);
  const palette = paletteOf(r, dark);
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = dark ? 'dark' : 'light';
    root.dataset.palette = palette;
    for (const [k] of THEME_COLORS) {
      const v = custom?.colors[k];
      if (v) root.style.setProperty(`--${k}`, v); else root.style.removeProperty(`--${k}`);
    }
    root.style.setProperty('--on-accent', onAccent(getComputedStyle(root).getPropertyValue('--accent').trim()));
  }, [dark, palette, custom]);
  return dark;
}

/* ------------------------------------------------------------ colour undo */
/** Earlier values of each colour, per theme: `${themeId}:${colour}` → oldest first; undefined = not set
 *  (the base's). Kept in memory, outside the Settings overlay, so closing it keeps the history. */
export const useColorUndo = create<{ stacks: Record<string, (string | undefined)[]> }>(() => ({ stacks: {} }));
const lastEdit: Record<string, number> = {};
/** Edits to one colour closer together than this are one step (dragging in the picker sends many). */
const GROUP_MS = 800;

/** Note that a colour is about to change from `prev`. */
export function recordColor(key: string, prev: string | undefined, now = Date.now()) {
  const grouped = now - (lastEdit[key] ?? -Infinity) < GROUP_MS;
  lastEdit[key] = now;
  if (grouped) return;
  const stacks = useColorUndo.getState().stacks;
  useColorUndo.setState({ stacks: { ...stacks, [key]: [...(stacks[key] ?? []), prev].slice(-50) } });
}

/** The colour's value before its last change; null when there is nothing to undo. */
export function undoColor(key: string): { value: string | undefined } | null {
  const stack = useColorUndo.getState().stacks[key];
  if (!stack?.length) return null;
  delete lastEdit[key]; // the next edit starts a new step
  useColorUndo.setState({ stacks: { ...useColorUndo.getState().stacks, [key]: stack.slice(0, -1) } });
  return { value: stack[stack.length - 1] };
}
