/* Journey: coming back: a reload restores the book, its clean-up, the layout and the position; the
 * position is kept on the server, and another device opens the book where it was left. */
import { test, expect, TITLE } from '../fixtures';

test('resume: reload, the library, and another device pick up where you left off', async ({ page, app, newDevice }) => {
  await app.startWithEpub();
  await app.palette('run the rules');
  await page.waitForFunction(() => (window.__reader.clean.getState().map?.counts().pending ?? 0) >= 3, null, { timeout: 10000 });
  await page.waitForFunction(() => window.__reader.clean.getState().save === 'saved', null, { timeout: 10000 });
  const rulesId: string = await page.evaluate(() => window.__reader.clean.getState().cleanup?.id);
  await page.keyboard.press(']');
  await page.keyboard.press(']');
  await app.palette('layout listen');
  await expect(page.locator('.dv-tab')).toHaveCount(1);
  await expect(page.locator('.controls-bar.open'), 'the Listen preset keeps the controls bar').toHaveCount(1);
  const before = await app.state();
  expect(before.index).toBeGreaterThan(0);

  await test.step('a reload reopens the document with its layout, clean-up and position', async () => {
    await page.waitForTimeout(500); // the position is saved as the page settles
    await page.reload();
    await page.waitForFunction((t) => window.__reader.reader.getState().book?.title === t, TITLE, { timeout: 15000 });
    await page.waitForSelector('.dv-tab');
    await expect(page.locator('.dv-tab')).toHaveCount(1);
    await page.waitForFunction((id) => window.__reader.clean.getState().cleanup?.id === id, rulesId, { timeout: 10000 });
    expect((await app.state()).index).toBe(before.index);
  });

  await test.step('H goes to the Library page, which lists the book with progress, and the server keeps the position', async () => {
    await page.keyboard.press('h');
    await page.locator('.library-page .lib-go').first().waitFor();
    expect(new URL(page.url()).pathname).toBe('/');
    await expect(page.locator('.lib-book.reading .lib-name')).toContainText(TITLE);
    await expect.poll(() => page.evaluate(() => fetch('/api/v1/documents').then((r) => r.json()).then((d) => d.documents[0])), { timeout: 8000 })
      .toMatchObject({ position: { index: before.index }, lastCleanupId: rulesId });
  });

  await test.step('another device (nothing cached) opens the book where it was left, with its clean-up', async () => {
    const d = await newDevice();
    await d.page.goto('/');
    await d.app.openBook(TITLE);
    await d.page.waitForFunction(() => !!window.__reader.clean.getState().map, null, { timeout: 10000 });
    const o = await d.page.evaluate(() => ({ index: window.__reader.reader.getState().index, cleanup: window.__reader.clean.getState().cleanup?.id }));
    expect(o).toEqual({ index: before.index, cleanup: rulesId });
  });

  await test.step('opening it again here resumes the reading position', async () => {
    await page.locator('.lib-book .lib-go').first().click();
    await page.waitForFunction(() => window.__reader.reader.getState().book !== null);
    expect((await app.state()).index).toBe(before.index);
  });
});
