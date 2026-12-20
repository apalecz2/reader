/* Journey: reading a PDF: its page view, its outline as chapters, and browsing its pages. */
import { test, expect, PDF } from '../fixtures';

test('pdf: the page view, the outline, and browsing by chapter and page', async ({ page, app }) => {
  await page.goto('/');
  await app.addBook(PDF());
  await page.locator('.lib-book .lib-go').waitFor({ timeout: 20000 });
  await page.locator('.lib-book .lib-go').click();
  await page.waitForFunction(() => window.__reader.reader.getState().book?.kind === 'pdf');
  await app.preset('Read');

  await test.step('the PDF opens, its page renders with the word highlighted', async () => {
    expect((await app.state()).words).toBeGreaterThan(10);
    await page.locator('.pdf-page canvas').first().waitFor();
    await expect(page.locator('.pdf-hl').first()).toBeVisible();
  });

  await test.step('its outline becomes chapters, and the page view follows to the next one', async () => {
    expect((await page.locator('.toc-item').allInnerTexts()).some((t) => t.includes('Part 3'))).toBe(true);
    await page.keyboard.press(']');
    await expect(page.locator('.panel-title')).toContainText('Page 2');
  });

  const chapter = async () => ((await page.locator('.original .select .select-value > span:not(.ghost)').textContent()) ?? '').trim();

  await test.step('next chapter steps through a chapter that starts mid-page; previous steps back', async () => {
    await app.choose(page.locator('.original .select'), 'Part 1');
    const seen: string[] = [];
    for (let k = 0; k < 3; k++) {
      await page.locator('[aria-label="Show next chapter"]').click();
      await page.waitForTimeout(200);
      seen.push(await chapter());
    }
    expect(seen).toEqual(['Part 2', 'Part 2b', 'Part 3']);
    await page.locator('[aria-label="Show previous chapter"]').click();
    await expect.poll(chapter).toBe('Part 2b');
  });

  await test.step('single-page mode shows one page and steps to the last', async () => {
    await page.locator('[aria-label="Scroll through all pages"]').click(); // one page at a time
    await app.choose(page.locator('.original .select'), 'Part 1');
    await page.locator('[aria-label="Next page"]').click();
    await page.locator('[aria-label="Next page"]').click();
    await expect(page.locator('.original .panel-title')).toContainText('Page 3');
    await expect(page.locator('.pdf-page:not([hidden])')).toHaveCount(1);
    await page.locator('[aria-label="Scroll through all pages"]').click();
  });
});
