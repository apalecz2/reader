/* Journey: a first visit to the library: the sample, adding books, finding them, removing one. */
import { test, expect, EPUB, PDF, TITLE } from '../fixtures';

test('library: first run, the sample, adding, finding and removing books', async ({ page, app, baseURL }) => {
  await test.step('the app opens on an empty Library page', async () => {
    await page.goto('/');
    await page.locator('.library-page').waitFor();
    expect(page.url()).toBe(baseURL);
    await expect(page.locator('.dv-tab')).toHaveCount(0);
    await expect(page.locator('.empty-card h2')).toHaveText('One word at a time, always in the same spot.');
  });

  await test.step('the sample opens without adding anything', async () => {
    await page.locator('.home-actions .btn', { hasText: 'Try the sample' }).click();
    await page.waitForFunction(() => window.__reader.reader.getState().book?.title === 'Welcome to Reader');
    expect(new URL(page.url()).pathname).toBe('/read/sample');
    await page.keyboard.press('h');
    await page.locator('.library-page').waitFor();
    expect(await app.docs()).toEqual([]);
  });

  let docId = '';
  await test.step('adding a book uploads it without running the rules', async () => {
    await app.addBook(EPUB());
    await page.locator('.lib-book .lib-name', { hasText: TITLE }).waitFor({ timeout: 20000 });
    const docs = await app.docs();
    expect(docs.map((d) => ({ title: d.title, cleanups: d.cleanups.length, last: d.lastCleanupId ?? null })))
      .toEqual([{ title: TITLE, cleanups: 0, last: null }]);
    docId = docs[0].id;
  });

  await test.step('a book expands into its original file, which downloads', async () => {
    await page.locator('.lib-book .lib-toggle').first().click();
    const [dl] = await Promise.all([page.waitForEvent('download'), app.choose(page.locator('.lib-book .lib-item .menu-btn').first(), 'Download')]);
    expect(dl.suggestedFilename()).toBe('e2e-book.epub');
    expect((await app.docs())[0].fileStored).toBe(true);
  });

  await test.step('opening a book goes to its workspace', async () => {
    await app.openBook(TITLE);
    expect(new URL(page.url()).pathname).toBe(`/read/${docId}`);
    await expect(page.locator('.topbar .icon-btn[aria-label="Add a book"]'), 'books are only added on the Library page').toHaveCount(0);
    await page.locator('.topbar .btn', { hasText: 'Library' }).click();
    await page.locator('.library-page').waitFor();
  });

  await test.step('adding a PDF on the Library page does not open it', async () => {
    await app.addBook(PDF());
    await page.locator('.lib-book').filter({ hasNotText: TITLE }).locator('.lib-go').waitFor({ timeout: 20000 });
    await expect(page.locator('.library-page')).toHaveCount(1);
    await expect(page.locator('.lib-book')).toHaveCount(2);
    await expect(page.locator('.home-sub')).toContainText('2 books');
  });

  await test.step('search narrows the list, and says when nothing matches', async () => {
    const search = page.getByLabel('Search the library');
    await search.fill('e2e test');
    await expect(page.locator('.lib-book')).toHaveCount(1);
    await expect(page.locator('.lib-book .lib-name')).toHaveText(TITLE);
    await search.fill('no such book');
    await expect(page.locator('.lib-book')).toHaveCount(0);
    await expect(page.locator('.lib .lib-empty')).toContainText('No books match');
    await search.fill('');
    await expect(page.locator('.lib-book')).toHaveCount(2);
  });

  await test.step('clicking a row opens the book; once started, it can be continued from the top', async () => {
    await page.locator('.lib-book', { hasText: TITLE }).locator('.lib-name').click();
    await page.waitForFunction((t) => window.__reader.reader.getState().book?.title === t, TITLE, { timeout: 15000 });
    await app.go(200);
    await page.keyboard.press('h');
    await expect(page.locator('.lib-continue h2')).toHaveText(TITLE);
    await expect(page.locator('.lib-book .lib-name').first(), 'the book read last comes first').toHaveText(TITLE);
  });

  await test.step('removing a book asks first, then deletes it from the server', async () => {
    const row = page.locator('.lib-book', { hasText: TITLE });
    if (!(await row.locator('.lib-details').count())) await row.locator('.lib-toggle').click();
    await row.locator('.btn', { hasText: 'Remove from library' }).click();
    await app.confirm(false);
    await expect(page.locator('.lib-book')).toHaveCount(2);
    await row.locator('.btn', { hasText: 'Remove from library' }).click();
    await app.confirm(true);
    await expect(page.locator('.lib-book')).toHaveCount(1);
    const onServer = await page.evaluate(() => fetch('/api/v1/documents').then((r) => r.json()).then((d) => d.documents.map((x: any) => x.title)));
    expect(onServer).not.toContain(TITLE);
  });
});
