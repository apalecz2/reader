/* Journey: arranging the workspace: panels, the side bar, which bar spans the window, presets, the
 * controls, the settings overlay and the notifications list. One book open throughout. */
import { test, expect, MOD } from '../fixtures';

test('workspace: panels, side bar, presets, controls, settings and notifications', async ({ page, app }) => {
  const frame = app.frame();
  await app.startWithEpub();
  await frame.locator('.w.cur').first().waitFor();

  await test.step('panels keep their content when hidden or moved, and the layout can’t be broken', async () => {
    const frameWords = () => page.evaluate(() => (document.querySelector('.book-frame') as HTMLIFrameElement | null)?.contentDocument?.querySelectorAll('.w').length ?? 0);
    const ws = () => page.evaluate(() => {
      const w = window.__reader.workspace.getState();
      return { groups: w.api.groups.length, panels: w.api.panels.length, compact: w.compact,
        label: (document.querySelector('.preset-picker .select-value > span:not(.ghost)')?.textContent ?? '') + (document.querySelector('.preset-picker .select.modified') ? ' (changed)' : '') };
    });
    const words0 = await frameWords();
    expect(words0).toBeGreaterThan(100);
    await page.evaluate(() => { const a = window.__reader.workspace.getState().api; a.getPanel('original').api.moveTo({ group: a.getPanel('focal').group }); });
    await page.locator('.dv-tab', { hasText: 'Focal Reader' }).click();
    await page.locator('.dv-tab', { hasText: 'Original' }).click();
    await expect.poll(frameWords, { message: 'the original page survives switching tabs' }).toBe(words0);
    await page.evaluate(() => { const a = window.__reader.workspace.getState().api; a.getPanel('original').api.moveTo({ group: a.getPanel('focal').group, position: 'bottom' }); });
    await expect.poll(frameWords, { message: 'the original page survives being moved' }).toBe(words0);
    await page.evaluate(() => window.__reader.workspace.getState().api.getPanel('focal').group.api.setSize({ height: 40 }));
    expect(await page.evaluate(() => window.__reader.workspace.getState().api.getPanel('focal').group.height), 'a panel can’t be crushed below its minimum').toBeGreaterThanOrEqual(200);
    expect((await ws()).label).toBe('Read (changed)');
    await app.preset('Reset Read layout');
    expect(await ws()).toMatchObject({ groups: 2, label: 'Read' });
    await page.setViewportSize({ width: 600, height: 900 });
    await expect.poll(ws, { message: 'a narrow window gets one tab group' }).toMatchObject({ compact: true, groups: 1, panels: 2 });
    await expect(page.locator('.sidebar.overlay'), 'when narrow, the side bar floats').toHaveCount(1);
    await page.setViewportSize({ width: 390, height: 800 });
    await page.locator('.top-more').click();
    await page.locator('.sheet-item', { hasText: 'Chapters' }).click();
    await expect(page.locator('.sidebar.open .toc-item').first(), 'on a phone, the side views open from the ⋯ sheet').toBeVisible();
    await page.keyboard.press(`${MOD}+b`);
    await page.setViewportSize({ width: 900, height: 400 });
    await expect.poll(ws, { message: 'a short window (a phone on its side) is compact too' }).toMatchObject({ compact: true, groups: 1 });
    await page.setViewportSize({ width: 1500, height: 900 });
    await expect.poll(ws, { message: 'the full layout comes back when wide' }).toMatchObject({ compact: false, groups: 2 });
    await expect.poll(frameWords).toBe(words0);
    await expect(page.locator('.sidebar.open'), 'with the side bar as it was').toHaveCount(1);
    await page.setViewportSize({ width: 880, height: 900 });
    await expect(page.locator('.sidebar.open'), 'on a tablet it would cover the layout, so it shuts').toHaveCount(0);
    expect(await ws()).toMatchObject({ compact: false, groups: 2 });
    await page.setViewportSize({ width: 1500, height: 900 });
    await expect(page.locator('.sidebar.open'), 'and opens again when there’s room').toHaveCount(1);
    await page.evaluate(() => { for (const p of [...window.__reader.workspace.getState().api.panels]) p.api.close(); });
    await page.locator('.ws-empty').waitFor();
    await page.locator('.ws-empty button', { hasText: 'Reset' }).click();
    expect((await ws()).groups, 'with every panel closed there is a way back').toBe(2);
    await frame.locator('.w.cur').first().waitFor();
  });

  await test.step('side bar: one view at a time, toggled like VS Code’s; a view moves to a tab and back', async () => {
    const side = () => page.evaluate(() => {
      const w = window.__reader.workspace.getState();
      const el = document.querySelector('.sidebar');
      return { open: !!el && el.classList.contains('open'), tabs: w.api.panels.map((p: any) => p.id).sort().join(','), shown: (document.querySelector('.side-view:not([hidden])') as HTMLElement | null)?.dataset.view };
    });
    await page.keyboard.press(`${MOD}+b`);
    expect((await side()).open, '⌘/Ctrl+B closes it').toBe(false);
    await page.keyboard.press(`${MOD}+b`);
    expect(await side(), '⌘/Ctrl+B opens it on the same view').toMatchObject({ open: true, shown: 'chapters' });
    await page.locator('.activity', { hasText: 'Clean-up' }).click();
    expect(await side(), 'the activity bar switches the view').toMatchObject({ open: true, shown: 'review' });
    await page.locator('.activity', { hasText: 'Clean-up' }).click();
    expect((await side()).open, 'clicking the shown view’s icon closes it').toBe(false);
    await page.keyboard.press('t');
    expect(await side(), 'T shows Chapters there').toMatchObject({ open: true, shown: 'chapters' });
    await page.locator('.side-head button[aria-label="Open as a tab"]').click();
    await expect(page.locator('.dv-tab', { hasText: 'Chapters' })).toHaveCount(1);
    await expect(page.locator('.toc-item')).toHaveCount(3);
    let b = await side();
    expect(!b.open && b.tabs.includes('chapters'), 'a view opens as a tab instead').toBe(true);
    await page.keyboard.press('t');
    b = await side();
    expect(!b.open && !b.tabs.includes('chapters'), 'as a tab, T closes it').toBe(true);
    await page.keyboard.press('t');
    await page.locator('.dv-tab', { hasText: 'Chapters' }).click();
    await page.locator('.tab-actions button[aria-label="Move to the side bar"]').click();
    await expect.poll(side, { message: 'a tab moves back into the side bar' }).toMatchObject({ open: true, shown: 'chapters' });
    expect((await side()).tabs).not.toContain('chapters');
    await page.locator('.side-head button[aria-label="Open as a tab"]').click();
    await page.locator('.activity', { hasText: 'Chapters' }).click();
    await expect.poll(side, { message: 'a view in a tab comes back with its icon' }).toMatchObject({ open: true, shown: 'chapters' });
    expect((await side()).tabs).not.toContain('chapters');
    // its width animates as it opens: measure once it has settled
    const width = async () => {
      let last = -1;
      for (;;) {
        const w = await page.locator('.sidebar').evaluate((el) => (el as HTMLElement).offsetWidth);
        if (w === last) return w;
        last = w;
        await page.waitForTimeout(100);
      }
    };
    const w0 = await width();
    const box = (await page.locator('.side-resize').boundingBox())!;
    await page.mouse.move(box.x + 3, box.y + 200);
    await page.mouse.down();
    await page.mouse.move(box.x + 83, box.y + 200, { steps: 4 });
    await page.mouse.up();
    const w1 = await width();
    expect(Math.abs(w1 - w0 - 80), `dragging its edge resizes it: ${w0} → ${w1}`).toBeLessThanOrEqual(4);
    await page.locator('.side-resize').dblclick();
  });

  await test.step('folding the Voice view’s Advanced section leaves the original page where it was scrolled', async () => {
    const scrollTop = () => frame.locator('html').evaluate((el) => el.scrollTop);
    await page.locator('.activity', { hasText: 'Listen' }).click();
    const box = (await page.locator('.book-frame').boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 300);
    await expect(page.locator('.back-pill'), 'browsing, not following the reader').toHaveCount(1);
    await expect.poll(scrollTop).toBeGreaterThan(0);
    await page.waitForTimeout(500); // the wheel scroll settles
    const top0 = await scrollTop();
    // tall enough for the view to fit folded but not open; real scroll bars (headless hides them) take room
    const rowWidth = () => page.locator('.voice-panel > section').first().evaluate((el) => el.getBoundingClientRect().width);
    const row0 = await rowWidth();
    for (let i = 0; i < 4; i++) {
      await page.locator('.voice-panel .adv-toggle').click();
      await page.waitForTimeout(100);
      expect(await scrollTop(), `after click ${i + 1}`).toBe(top0);
      expect(await rowWidth(), 'the view’s own content doesn’t shift for its scroll bar').toBe(row0);
    }
    await page.locator('.back-pill').click();
    await page.locator('.activity', { hasText: 'Chapters' }).click();
  });

  await test.step('which bar spans the window: the side bar’s full height, or the controls bar’s full width', async () => {
    const geo = () => page.evaluate(() => {
      const r = (q: string) => document.querySelector(q)!.getBoundingClientRect();
      const bar = r('.controls-bar.open'), side = r('.sidebar'), act = r('.activity-bar');
      return { barLeft: Math.round(bar.left), sideRight: Math.round(side.right), sideBottom: Math.round(side.bottom), actBottom: Math.round(act.bottom), barTop: Math.round(bar.top), h: innerHeight };
    });
    let g = await geo();
    expect(g.barLeft >= g.sideRight - 1 && g.sideBottom === g.h && g.actBottom === g.h, `side bar full height by default: ${JSON.stringify(g)}`).toBe(true);
    await page.keyboard.press(`${MOD}+Comma`);
    await app.choose(page.locator('.settings-modal .select[aria-label="Which bar spans the window"]'), 'controls');
    await page.keyboard.press('Escape');
    g = await geo();
    expect(g.barLeft === 0 && Math.abs(g.sideBottom - g.barTop) <= 1 && Math.abs(g.actBottom - g.barTop) <= 1, `controls full width: ${JSON.stringify(g)}`).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem('reader:full-span'))).toBe('controls');
    await app.palette('swap full-height');
    // the palette runs its command just after it closes
    await page.waitForFunction(() => window.__reader.workspace.getState().fullSpan === 'side', null, { timeout: 2000 });
    g = await geo();
    expect(g.barLeft >= g.sideRight - 1 && g.sideBottom === g.h, `the palette swaps it back: ${JSON.stringify(g)}`).toBe(true);
  });

  await test.step('presets: each built-in sets its tabs, side bar and controls; your own keeps them', async () => {
    const now = () => page.evaluate(() => {
      const w = window.__reader.workspace.getState();
      const side = document.querySelector('.sidebar');
      return {
        tabs: w.api.panels.map((p: any) => p.id).sort().join(','),
        side: side?.classList.contains('open') ? (document.querySelector('.side-view:not([hidden])') as HTMLElement | null)?.dataset.view ?? '?' : null,
        bar: !!document.querySelector('.controls-bar.open'), label: document.querySelector('.preset-picker .select-value > span:not(.ghost)')?.textContent,
      };
    });
    const want: Record<string, object> = {
      Read: { tabs: 'focal,original', side: 'chapters', bar: true },
      Listen: { tabs: 'focal', side: null, bar: true },
      Browse: { tabs: 'focal,original', side: 'chapters', bar: true },
      Process: { tabs: 'focal,original', side: 'review', bar: true },
      Lab: { tabs: 'lab', side: null, bar: false },
    };
    for (const [name, w] of Object.entries(want)) {
      await app.preset(name);
      await expect.poll(now, { message: `preset ${name}` }).toEqual({ ...w, label: name });
    }
    await app.preset('Read');
    await page.locator('.activity', { hasText: 'Listen' }).click();
    await page.locator('.side-tabs button', { hasText: 'Recording' }).click();
    await page.keyboard.press(`${MOD}+j`);
    await page.keyboard.press(`${MOD}+Comma`);
    await page.locator('.settings-modal .btn', { hasText: 'Save current layout as preset' }).click();
    await page.getByLabel('Preset name').fill('Mine');
    await page.getByLabel('Preset name').press('Enter');
    await page.keyboard.press('Escape');
    await app.preset('Listen');
    await app.preset('Mine');
    await expect.poll(now, { message: 'your own preset brings back its side bar view and controls' })
      .toEqual({ tabs: 'focal,original', side: 'speech', bar: false, label: 'Mine' });
    await app.preset('Read');
    await expect.poll(now).toEqual({ ...want.Read, label: 'Read' });
  });

  await test.step('controls: a bar under the workspace, or a panel under a page', async () => {
    const bar = page.locator('.controls-bar.open');
    const controlsPanel = () => page.evaluate(() => !!window.__reader.workspace.getState().api.getPanel('controls'));
    await expect(bar).toHaveCount(1);
    expect(await controlsPanel()).toBe(false);
    await page.keyboard.press('ControlOrMeta+j');
    await expect(bar, '⌘/Ctrl+J hides the bar').toHaveCount(0);
    await page.keyboard.press('ControlOrMeta+j');
    await expect(bar, '⌘/Ctrl+J shows it again').toHaveCount(1);
    await page.locator('.dv-tab', { hasText: 'Focal Reader' }).click();
    await page.locator('.controls-bar button[aria-label="Open controls as a panel"]').click();
    await expect(bar).toHaveCount(0);
    const placed = await page.evaluate(() => {
      const a = window.__reader.workspace.getState().api;
      const c = a.getPanel('controls'), f = a.getPanel('focal');
      if (!c || !f) return null;
      const cr = c.group.element.getBoundingClientRect(), fr = f.group.element.getBoundingClientRect();
      return { below: cr.top >= fr.bottom - 2, sameColumn: Math.abs(cr.left - fr.left) < 2 && Math.abs(cr.width - fr.width) < 2, alone: c.group.panels.length === 1 };
    });
    expect(placed, 'as a panel, it splits under the current page').toEqual({ below: true, sameColumn: true, alone: true });
    await page.keyboard.press('ControlOrMeta+j');
    await expect(bar, 'bringing the bar back closes the panel').toHaveCount(1);
    expect(await controlsPanel()).toBe(false);
  });

  await test.step('settings: an overlay; search narrows it; nav jumps; Escape and clicking outside close it', async () => {
    expect((await page.locator('.dv-tab').allInnerTexts()).some((t) => t.includes('Settings'))).toBe(false);
    await page.keyboard.press(`${MOD}+Comma`);
    await page.locator('.settings-modal').waitFor();
    const rows0 = await page.locator('.settings-body .row').count();
    expect(rows0).toBeGreaterThan(1);
    await page.locator('.settings-top input').fill('typeface');
    await expect(page.locator('.settings-body .row')).toHaveCount(1);
    await expect(page.locator('.settings-nav button')).toHaveText(['Reading']);
    const before = await page.evaluate(() => window.__reader.reader.getState().playing);
    await page.keyboard.press('Space');
    expect(await page.evaluate(() => window.__reader.reader.getState().playing), 'typing in the overlay doesn’t reach the reader').toBe(before);
    await page.locator('.settings-top input').fill('');
    for (const name of ['Workspace', 'Appearance', 'Read aloud', 'Reading', 'Workspace']) {
      await page.locator('.settings-nav button', { hasText: name }).click();
      await expect.poll(() => page.evaluate((name) => {
        const body = document.querySelector('.settings-body')!;
        const h = [...body.querySelectorAll('section h3')].find((x) => x.textContent === name)!;
        const top = h.getBoundingClientRect().top - body.getBoundingClientRect().top;
        return document.querySelector('.settings-nav button.on')?.textContent === name && top >= 0 && top < 40;
      }, name), { message: `the ${name} section jumps to the top and stays selected` }).toBe(true);
    }
    for (let i = 0; i < 80; i++) await page.keyboard.press('Tab');
    expect(await page.evaluate(() => document.activeElement === document.body || !!document.activeElement?.closest('dialog')), 'Tab never reaches the page behind').toBe(true);
    await page.keyboard.press('Escape');
    await expect(page.locator('.settings-modal')).toHaveCount(0);
    await page.locator('.top-app button[aria-label="Settings"]').click();
    await page.locator('.settings-modal').waitFor();
    await page.mouse.click(5, 300);
    await expect(page.locator('.settings-modal')).toHaveCount(0);
  });

  await test.step('notifications: a problem marks the bell; opening the list shows it and clears the mark', async () => {
    const bell = page.locator('.activity.notif-btn');
    await expect(bell.locator('.notif-dot')).toHaveCount(0);
    await page.evaluate(() => window.__reader.notify({ text: 'E2E problem', detail: 'details here', error: true }));
    await expect(page.locator('.island.error')).toContainText('E2E problem');
    await expect(bell.locator('.notif-dot')).toHaveAttribute('aria-label', '1 new problem');
    await bell.click();
    await expect(page.locator('.sidebar.open [data-view="notifications"]:not([hidden])')).toHaveCount(1);
    const card = page.locator('.notices .notice.error', { hasText: 'E2E problem' });
    await expect(card).toContainText('details here');
    await expect(bell.locator('.notif-dot')).toHaveCount(0);
    await card.getByRole('button', { name: 'Dismiss' }).click();
    await expect(page.locator('.notice-empty')).toHaveText('Nothing needs your attention');
    await bell.click();
    await expect(bell).toHaveAttribute('aria-pressed', 'false');
  });

  await test.step('reopening a book with a side view as a tab leaves the page filling the window, not scrolled', async () => {
    await app.preset('Read');
    await page.locator('.side-head button[aria-label="Open as a tab"]').click();
    await page.keyboard.press(']');
    await page.waitForTimeout(500); // the layout is saved
    await page.keyboard.press('h');
    await page.locator('.library-page').waitFor();
    await app.openBook('E2E Test Book');
    await expect(page.locator('.toc-item.current')).toHaveCount(1);
    expect(await page.evaluate(() => ({ top: document.documentElement.scrollTop, past: document.documentElement.scrollHeight - innerHeight }))).toEqual({ top: 0, past: 0 });
  });
});
