/* Journey: one clean-up edited in two tabs at once. The tab that saves second has an old revision:
 * its changes are kept as a copy, it loads the latest, and nothing either tab did is lost. */
import { test, expect, helpers, watchErrors } from '../fixtures';
import type { Page } from '@playwright/test';

// the stale save is refused with 409 (by design), which the browser logs
test.use({ allowedErrors: /status of 409/ });

const cleanupLoaded = (page: Page, id: string) =>
  page.waitForFunction((id) => window.__reader.clean.getState().cleanup?.id === id && !!window.__reader.clean.getState().map, id, { timeout: 10000 });
const saved = (page: Page) => page.waitForFunction(() => window.__reader.clean.getState().save === 'saved', null, { timeout: 10000 });

test('clean-up conflict: two tabs edit the same clean-up, and neither loses its changes', async ({ page, context, app }) => {
  await app.startWithEpub();
  await app.palette('run the rules');
  await page.waitForFunction(() => (window.__reader.clean.getState().map?.counts().pending ?? 0) >= 3, null, { timeout: 10000 });
  await saved(page);
  const { docId, rulesId } = await page.evaluate(() => ({ docId: window.__reader.reader.getState().bookId as string, rulesId: window.__reader.clean.getState().cleanup.id as string }));

  const tab2 = await context.newPage();
  const errors2 = watchErrors(tab2, (_url, text) => /status of 409/.test(text));
  const app2 = helpers(tab2);
  await test.step('a second tab opens the same book and clean-up', async () => {
    await tab2.goto(page.url());
    await cleanupLoaded(tab2, rulesId);
    expect((await app2.clean()).pending).toBeGreaterThanOrEqual(3);
  });

  await test.step('the first tab accepts every mark and saves', async () => {
    await app.palette('layout process');
    await page.locator('.review-bulk .btn', { hasText: 'Accept' }).click();
    await saved(page);
  });

  await test.step('the second tab, still on the old revision, rejects a mark: told, its change kept as a copy', async () => {
    await app2.palette('layout process');
    await tab2.locator('.mark-row').first().click();
    await tab2.locator('.review').press('r');
    await expect(tab2.locator('.island.error')).toContainText('changed on another device');
    await expect(tab2.locator('.island.error')).toContainText('(this device)');
  });

  await test.step('the second tab now shows the latest version: the first tab’s accepted marks', async () => {
    await cleanupLoaded(tab2, rulesId);
    await expect.poll(app2.clean).toMatchObject({ pending: 0 });
    expect((await app2.clean()).accepted).toBeGreaterThanOrEqual(3);
  });

  await test.step('the server keeps both: the original with the accepts, the copy with the rejection', async () => {
    const all = await page.evaluate(async (docId) => {
      const doc = (await fetch('/api/v1/documents').then((r) => r.json())).documents.find((d: any) => d.id === docId);
      return Promise.all(doc.cleanups.map((c: any) => fetch(`/api/v1/cleanups/${c.id}`).then((r) => r.json())));
    }, docId);
    const count = (c: any, status: string) => c.map.marks.filter((m: any) => m.status === status).length;
    const original = all.find((c: any) => c.id === rulesId);
    const copy = all.find((c: any) => c.id !== rulesId);
    expect(all).toHaveLength(2);
    expect(count(original, 'accepted')).toBeGreaterThanOrEqual(3);
    expect(count(original, 'rejected')).toBe(0);
    expect(copy.name).toMatch(/ \(this device\)$/);
    expect(count(copy, 'rejected')).toBe(1);
    expect(count(copy, 'accepted')).toBe(0);
  });

  expect(errors2, 'errors in the second tab').toEqual([]);
});
