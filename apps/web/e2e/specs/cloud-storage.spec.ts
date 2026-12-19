/* Journey (cloud, accounts that keep book files on the server): with room, a file is stored and every
 * device opens the book without asking for it; with the storage full, adding a book is refused
 * clearly and leaves nothing half-added. */
import { randomUUID } from 'node:crypto';
import { test, expect, EPUB, TITLE } from '../fixtures';
import { signIn, type Account } from '../cloud';

const ROOMY: Account = { id: randomUUID(), email: 'roomy@example.test' };
const FULL: Account = { id: randomUUID(), email: 'full@example.test' };

test.use({
  serverEnv: {
    E2E_GRANTS: JSON.stringify([
      { user: ROOMY.id, feature: 'cloud_files' },
      { user: FULL.id, feature: 'cloud_files' }, { user: FULL.id, feature: 'storage', quota: 1000 }, // smaller than the book
    ]),
  },
  // the refused upload: 413 (by design), and the add's own error report
  allowedErrors: /status of 413|storage is full/,
});

test('cloud storage: a stored file opens on every device', async ({ page, app, newDevice }) => {
  await page.goto('/');
  await signIn(page, ROOMY);
  await page.locator('.account-menu > .btn').click();
  await expect(page.locator('.account-storage')).toContainText('Book files are kept on the server.');
  await page.locator('.account-menu > .btn').click();
  await app.addBook(EPUB());
  await page.locator('.lib-book .lib-name', { hasText: TITLE }).waitFor({ timeout: 20000 });
  expect((await app.docs())[0].fileStored).toBe(true);

  const d = await newDevice();
  await d.page.goto('/');
  await signIn(d.page, ROOMY);
  await expect(d.page.locator('.lib-book', { hasText: TITLE })).not.toContainText('file on your other devices');
  let asked = false;
  d.page.once('filechooser', () => { asked = true; });
  await d.app.openBook(TITLE);
  expect(asked).toBe(false);
  expect(await d.app.word()).toBe('Alpha');
});

test('cloud storage: with the storage full, adding is refused and nothing is half-added', async ({ page, app }) => {
  await page.goto('/');
  await signIn(page, FULL);
  await app.addBook(EPUB());
  await expect(page.locator('.island.error')).toContainText('storage is full');
  await expect(page.locator('.library-banner')).toHaveCount(0); // no "Adding…" left behind
  await expect(page.locator('.empty-card')).toBeVisible();
  await page.reload();
  await page.locator('.library-page:not(.signin-page)').waitFor();
  await expect(page.locator('.empty-card')).toBeVisible();
  expect(await app.docs()).toEqual([]);
});
