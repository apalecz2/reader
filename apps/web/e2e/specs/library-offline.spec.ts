/* Journey: the server can't be reached: the library says so, adding waits, and a book read before
 * on this device still opens from its cache. Clean-up marks changed meanwhile are sent later. */
import { test, expect, TITLE } from '../fixtures';

// every API request fails while cut off; the browser logs each one
test.use({ allowedErrors: /\/api\/|ERR_FAILED|Failed to fetch|NetworkError/ });

test('offline: the library says the server is unreachable; a cached book still opens', async ({ page, app }) => {
  await app.startWithEpub(); // opening it once caches it on this device
  const index = (await app.state()).index;
  await page.keyboard.press('h');
  await page.locator('.library-page').waitFor();

  await test.step('cut off from the server, the library says so and can’t add books', async () => {
    await page.route('**/api/**', (r) => r.abort('failed'));
    await page.reload();
    await expect(page.locator('.library-banner.warn')).toContainText('The server can’t be reached');
    await expect(page.locator('.home-actions .btn', { hasText: 'Add books' })).toBeDisabled();
    await expect(page.locator('.lib-book .lib-name')).toHaveText(TITLE);
  });

  await test.step('the cached book still opens where it was', async () => {
    await app.openBook(TITLE);
    expect((await app.state()).index).toBe(index);
    expect(await app.word()).toBe('Alpha');
  });

  await test.step('back online, the warning clears (by itself, or with Try again)', async () => {
    await page.unroute('**/api/**');
    await page.keyboard.press('h');
    await page.locator('.library-page').waitFor();
    // the page may notice by itself first, so the button can vanish before it is pressed
    await expect(async () => {
      const again = page.locator('.library-banner.warn .btn', { hasText: 'Try again' });
      if (await again.isVisible()) await again.click({ timeout: 1000 });
      await expect(page.locator('.library-banner.warn')).toHaveCount(0, { timeout: 1000 });
    }).toPass({ timeout: 10000 });
    await expect(page.locator('.home-actions .btn', { hasText: 'Add books' })).toBeEnabled();
  });
});

test('offline: clean-up marks changed while cut off survive leaving the book, and are saved on return', async ({ page, app }) => {
  const save = (want: string) => page.waitForFunction((w) => window.__reader.clean.getState().save === w && !!window.__reader.clean.getState().map, want, { timeout: 10000 });
  await app.startWithEpub();
  await app.palette('run the rules');
  await page.waitForFunction(() => (window.__reader.clean.getState().map?.counts().pending ?? 0) >= 3, null, { timeout: 10000 });
  await save('saved');
  const id = await page.evaluate(() => window.__reader.clean.getState().cleanup.id as string);

  await test.step('cut off, reject a mark, and reload the page', async () => {
    await page.route('**/api/**', (r) => r.abort('failed'));
    await app.palette('layout process');
    await page.locator('.mark-row').first().click();
    await page.locator('.review').press('r');
    await expect(page.locator('.island')).toContainText('aren’t saved');
    await page.reload();
  });

  await test.step('back online, the book shows the change and the server has it', async () => {
    await page.unroute('**/api/**');
    await page.goto('/');
    await app.openBook(TITLE);
    await save('saved');
    expect((await app.clean()).rejected).toBe(1);
    const c = await page.evaluate((id) => fetch(`/api/v1/cleanups/${id}`).then((r) => r.json()), id);
    expect(c.map.marks.filter((m: { status: string }) => m.status === 'rejected')).toHaveLength(1);
  });
});
