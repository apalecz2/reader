/* Journey (cloud build): signing in, each account seeing only its own library, the account menu,
 * and signing out, which forgets this device's copy of the library. */
import { randomUUID } from 'node:crypto';
import { test, expect, EPUB, TITLE } from '../fixtures';
import { signIn, stubSupabase, type Account } from '../cloud';

// another account's book is a 404 (by design: never 403), which the browser logs
test.use({ allowedErrors: /\/api\/v1\/documents\/|status of 404|no such document/ });

const A: Account = { id: randomUUID(), email: 'a@example.test' };
const B: Account = { id: randomUUID(), email: 'b@example.test' };

test('cloud: sign in, a library of your own, the account menu, sign out', async ({ page, context, app }) => {
  await stubSupabase(context);

  await test.step('signed out, the app asks you to sign in, and sends the link', async () => {
    await page.goto('/');
    await expect(page.locator('.signin-card h2')).toHaveText('Sign in to your library');
    await page.getByLabel('Email').fill(A.email);
    await page.locator('.signin-form .btn.primary').click();
    await expect(page.locator('.signin-card h2')).toHaveText('Check your email');
    await expect(page.locator('.signin-card strong')).toHaveText(A.email);
  });

  let bookId = '';
  await test.step('signed in as A: an empty library; adding a book', async () => {
    await signIn(page, A);
    await expect(page.locator('.empty-card h2')).toBeVisible();
    await app.addBook(EPUB());
    await page.locator('.lib-book .lib-name', { hasText: TITLE }).waitFor({ timeout: 20000 });
    bookId = (await app.docs())[0].id;
  });

  await test.step('the account menu shows who is signed in and their storage', async () => {
    await page.locator('.account-menu > .btn').click();
    await expect(page.locator('.account-menu > .btn')).toHaveText(A.email);
    await expect(page.locator('.account-storage')).toContainText('stored');
    await page.locator('.account-menu > .btn').click();
  });

  await test.step('A reads the book in the cloud build', async () => {
    await app.openBook(TITLE);
    expect(new URL(page.url()).pathname).toBe(`/read/${bookId}`);
    expect(await app.word()).toBe('Alpha');
    await page.keyboard.press('h');
    await page.locator('.library-page').waitFor();
  });

  await test.step('signing out returns to the sign-in page and forgets this device’s copy of A’s library', async () => {
    await page.locator('.account-menu > .btn').click();
    await page.locator('.account-pop .btn', { hasText: 'Sign out' }).click();
    await expect(page.locator('.signin-card h2')).toHaveText('Sign in to your library');
    await expect.poll(() => page.evaluate(async (id) => (await indexedDB.databases()).some((d) => d.name?.includes(id)), A.id)).toBe(false);
  });

  await test.step('B, on the same device, sees none of A’s books, and can’t open A’s book by its link', async () => {
    await signIn(page, B);
    await expect(page.locator('.empty-card h2')).toBeVisible();
    expect(await app.docs()).toEqual([]);
    const code = await page.evaluate((id) => {
      const token = JSON.parse(localStorage.getItem('sb-supabase-auth-token')!).access_token;
      return fetch(`/api/v1/documents/${id}`, { headers: { authorization: `Bearer ${token}` } }).then((r) => r.status);
    }, bookId);
    expect(code, 'with B’s own token, A’s book is not found').toBe(404);
    await page.goto(`/read/${bookId}`);
    await expect(page.locator('.island.error')).toContainText('Couldn’t open this book');
    expect(await page.evaluate(() => window.__reader.reader.getState().book?.title ?? null)).not.toBe(TITLE);
  });
});
