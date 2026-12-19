/* Journey (cloud, a free account): book files stay on your devices. A second device sees the book,
 * asks for its file once (refusing a different file), then opens it where the first device left off. */
import { randomUUID } from 'node:crypto';
import { test, expect, EPUB, PDF, TITLE, watchErrors } from '../fixtures';
import { signIn, type Account } from '../cloud';

const A: Account = { id: randomUUID(), email: 'devices@example.test' };

test('cloud devices: the file asked for once on a second device, then the book resumes there', async ({ page, app, newDevice }) => {
  let index = 0;
  await test.step('the first device adds a book (its file stays there) and reads into it', async () => {
    await page.goto('/');
    await signIn(page, A);
    await app.addBook(EPUB());
    await page.locator('.lib-book .lib-name', { hasText: TITLE }).waitFor({ timeout: 20000 });
    expect((await app.docs())[0].fileStored).toBe(false);
    await app.openBook(TITLE);
    await page.keyboard.press(']');
    await page.keyboard.press(']');
    index = (await app.state()).index;
    expect(index).toBeGreaterThan(0);
    await page.keyboard.press('h'); // leaving sends the position
    await page.locator('.library-page').waitFor();
  });

  const d = await newDevice();
  const errors = watchErrors(d.page);
  const row = d.page.locator('.lib-book', { hasText: TITLE });

  await test.step('the second device lists the book, saying its file is on the other devices', async () => {
    await d.page.goto('/');
    await signIn(d.page, A);
    await expect(row).toContainText('file on your other devices');
    await expect.poll(async () => (await d.app.docs())[0]?.position?.index).toBe(index);
  });

  await test.step('opening it asks for the file, and refuses a different one', async () => {
    const [chooser] = await Promise.all([d.page.waitForEvent('filechooser'), row.locator('.lib-go').click()]);
    await chooser.setFiles(PDF());
    await expect(d.page.locator('.island.error')).toContainText('That isn’t the file');
    await expect(d.page.locator('.library-page')).toHaveCount(1);
  });

  await test.step('given the right file, it opens where the first device left off', async () => {
    const [chooser] = await Promise.all([d.page.waitForEvent('filechooser'), row.locator('.lib-go').click()]);
    await chooser.setFiles(EPUB());
    await d.page.waitForFunction((t) => window.__reader.reader.getState().book?.title === t, TITLE, { timeout: 15000 });
    expect((await d.app.state()).index).toBe(index);
  });

  await test.step('after a reload the second device keeps the file: no asking again', async () => {
    await d.page.goto('/');
    await expect(row).not.toContainText('file on your other devices');
    let asked = false;
    d.page.once('filechooser', () => { asked = true; });
    await d.app.openBook(TITLE);
    expect(asked).toBe(false);
  });

  expect(errors, 'errors on the second device').toEqual([]);
});
