/* Journey: the server can't be reached: the library says so, adding waits, and a book read before
 * on this device still opens from its cache. */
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
