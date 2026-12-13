import { describe, expect, it } from 'vitest';
import { prepareLayout, setPanelDefs } from '../src/app/workspace';
import { PANEL_DEFS } from '../src/app/panels';

setPanelDefs(PANEL_DEFS);

const leaf = (views: string[], activeView = views[0]) => ({ type: 'leaf', data: { views, activeView, id: views.join('-') }, size: 300 });
const panel = (id: string, contentComponent = id) => ({ id, contentComponent, title: 'Old ' + id });
const layout = (root: unknown, panels: Record<string, unknown>, floatingGroups: unknown[] = []) =>
  ({ grid: { root, width: 1200, height: 800, orientation: "HORIZONTAL" }, panels, floatingGroups }) as any;

describe('stored layouts', () => {
  it('drops panels that no longer exist, and groups left empty', () => {
    const out = prepareLayout(layout(
      { type: 'branch', data: [leaf(['ghost']), leaf(['focal', 'gone'], 'gone'), leaf(['original'])] },
      { ghost: panel('ghost'), gone: panel('gone'), focal: panel('focal'), original: panel('original') },
    )) as any;
    expect(out.grid.root.data).toHaveLength(2);
    expect(out.grid.root.data[0].data).toMatchObject({ views: ['focal'], activeView: 'focal' });
    expect(Object.keys(out.panels).sort()).toEqual(['focal', 'original']);
  });

  it('applies current titles, keeps content alive and sets minimum sizes', () => {
    const out = prepareLayout(layout({ type: 'branch', data: [leaf(['focal'])] }, { focal: panel('focal') })) as any;
    expect(out.panels.focal).toMatchObject({ title: 'Focal Reader', renderer: 'always', minimumWidth: 300, minimumHeight: 200 });
  });

  it('keeps floating groups that still have panels, and never restores popouts', () => {
    const out = prepareLayout({
      ...layout({ type: 'branch', data: [leaf(['focal'])] }, { focal: panel('focal'), chapters: panel('chapters') },
        [{ data: leaf(['chapters']).data, position: { top: 0, left: 0, width: 200, height: 200 } }, { data: leaf(['ghost']).data, position: {} }]),
      popoutGroups: [{ data: leaf(['library']).data }],
    } as never) as any;
    expect(out.floatingGroups).toHaveLength(1);
    expect(out.popoutGroups).toBeUndefined();
  });

  it('refuses what it cannot use: garbage, a panel under another component, nothing left', () => {
    expect(prepareLayout(null as never)).toBeNull();
    expect(prepareLayout({ grid: 3 } as never)).toBeNull();
    expect(prepareLayout(layout({ type: 'branch', data: [leaf(['focal'])] }, { focal: panel('focal', 'original') }))).toBeNull();
    expect(prepareLayout(layout({ type: 'branch', data: [leaf(['ghost'])] }, { ghost: panel('ghost') }))).toBeNull();
  });

  it('keeps companion tabs (any c: id, drawn by the companion component), not one under another component', () => {
    const out = prepareLayout(layout({ type: 'branch', data: [leaf(['focal', 'c:Ab12Cd34', 'c:bogus000'])] },
      { focal: panel('focal'), 'c:Ab12Cd34': panel('c:Ab12Cd34', 'companion'), 'c:bogus000': panel('c:bogus000', 'focal') })) as any;
    expect(out.grid.root.data[0].data.views).toEqual(['focal', 'c:Ab12Cd34']);
    expect(out.panels['c:Ab12Cd34']).toMatchObject({ contentComponent: 'companion', renderer: 'always', minimumWidth: 260 });
  });
});
