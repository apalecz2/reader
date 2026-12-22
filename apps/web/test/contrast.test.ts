import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrast, onAccent, PALETTES } from '../src/app/themes';

const css = readFileSync(join(__dirname, '../src/styles.css'), 'utf8');
const palette = (id: string): Record<string, string> => {
  const body = css.match(new RegExp(`\\[data-palette="${id}"\\] \\{([^}]*)\\}`))![1];
  return Object.fromEntries([...body.matchAll(/--([\w-]+): (#[0-9a-f]{6})/g)].map((m) => [m[1], m[2]]));
};
/** color-mix(in srgb, a <t>, b). */
const mix = (a: string, b: string, t: number) => '#' + [1, 3, 5]
  .map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * t + parseInt(b.slice(i, i + 2), 16) * (1 - t)).toString(16).padStart(2, '0')).join('');

describe('every premade theme is readable (WCAG AA, 4.5:1)', () => {
  // the shares styles.css mixes: --accent-text and --accent-soft
  const share = (name: string) => +css.match(new RegExp(`--${name}: color-mix\\(in srgb, var\\(--accent\\) (\\d+)%`))![1] / 100;
  it.each(PALETTES.map((p) => p.id))('%s', (id) => {
    const c = palette(id);
    for (const bg of ['bg', 'surface', 'surface-2']) for (const fg of ['text', 'muted', 'warn']) {
      expect(contrast(c[fg], c[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const bg of ['bg', 'surface']) {
      expect(contrast(mix(c.accent, c.text, share('accent-text')), mix(c.accent, c[bg], share('accent-soft'))), `accent text on its tint over ${bg}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(contrast(onAccent(c.accent), c.accent), 'text on the accent').toBeGreaterThanOrEqual(4.5);
    expect(contrast(c.surface, c.danger), 'text on danger').toBeGreaterThanOrEqual(4.5);
  });
});
