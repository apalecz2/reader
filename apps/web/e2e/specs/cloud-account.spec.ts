/* Journey (cloud): your data out, then your account gone. Export downloads everything; deleting the
 * account asks first, signs you out, and leaves nothing on the server. */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test, expect, EPUB, TITLE } from '../fixtures';
import { signIn, type Account } from '../cloud';

const A: Account = { id: randomUUID(), email: 'account@example.test' };

test('cloud account: export my data, then delete the account', async ({ page, app }) => {
  const menu = page.locator('.account-menu > .btn');
  const item = (name: string) => page.locator('.account-pop .btn', { hasText: name });

  await page.goto('/');
  await signIn(page, A);
  await app.addBook(EPUB());
  await page.locator('.lib-book .lib-name', { hasText: TITLE }).waitFor({ timeout: 20000 });

  await test.step('Export my data downloads the library as JSON', async () => {
    await menu.click();
    const [dl] = await Promise.all([page.waitForEvent('download'), item('Export my data').click()]);
    expect(dl.suggestedFilename()).toBe('reader-export.json');
    const text = readFileSync((await dl.path())!, 'utf8');
    expect(() => JSON.parse(text)).not.toThrow();
    expect(text).toContain(TITLE);
  });

  await test.step('deleting the account asks first; saying no keeps everything', async () => {
    if (!(await item('Delete account').isVisible())) await menu.click();
    page.once('dialog', (d) => d.dismiss());
    await item('Delete account').click();
    await expect(page.locator('.lib-book')).toHaveCount(1);
  });

  await test.step('saying yes deletes it and signs out', async () => {
    if (!(await item('Delete account').isVisible())) await menu.click();
    page.once('dialog', (d) => d.accept());
    await item('Delete account').click();
    await expect(page.locator('.signin-card h2')).toHaveText('Sign in to your library');
  });

  await test.step('signing in again (a new account with the same sign-in) finds nothing left', async () => {
    await signIn(page, A);
    await expect(page.locator('.empty-card h2')).toBeVisible();
    expect(await app.docs()).toEqual([]);
  });
});
