/* Journey: the Voice Lab: a silent-reading calibration that finds a ceiling, the profile it makes,
 * and a listening calibration spoken by the Lab's own engine. */
import { test, expect } from '../fixtures';

test('lab: reading and listening calibrations', async ({ page, app }) => {
  await app.startWithEpub();
  await app.palette('layout lab');
  await page.locator('.lab').waitFor();

  await test.step('the Lab layout is the Voice Lab on its own, without the controls bar', async () => {
    const tabs = await page.locator('.dv-tab').allInnerTexts();
    expect(tabs.length, tabs.join(', ')).toBe(1);
    expect(tabs[0]).toContain('Voice Lab');
    await expect(page.locator('.controls-bar.open')).toHaveCount(0);
  });

  const answer = async (right: boolean) => {
    await page.locator('.lab .btn', { hasText: 'Play passage' }).click();
    await page.locator('.lab-check legend').waitFor({ timeout: 15000 });
    const q = await page.locator('.lab-check legend').innerText();
    const ans = await page.evaluate((q) => { const p = window.__reader.passages.find((x: any) => x.question === q); return p.options[p.answer] as string; }, q);
    const labels = await page.locator('.lab-check fieldset label').allInnerTexts();
    const k = right ? labels.findIndex((t) => t.trim() === ans) : labels.findIndex((t) => t.trim() !== ans);
    await page.locator('.lab-check fieldset label').nth(k).click();
    await page.locator('.lab-check .btn', { hasText: 'Check' }).click();
    const ok = await page.locator('.lab-feedback .ok').count();
    await page.locator('.lab-feedback .btn').click();
    return ok;
  };

  await test.step('a silent calibration scores answers and finds the ceiling; the profile shows it', async () => {
    await app.choose(page.locator('.lab-row .select').nth(0), 'read');
    await app.choose(page.locator('.lab-row .select').nth(1), 'recall');
    await page.locator('.lab-row input[type=number]').nth(0).fill('800');
    await page.locator('.lab-row input[type=number]').nth(1).fill('100');
    await page.locator('.lab .btn', { hasText: 'Start calibration' }).click();
    expect([await answer(true), await answer(false), await answer(false)]).toEqual([1, 0, 0]);
    await expect(page.locator('.lab-body h4')).toContainText('830 wpm');
    await page.locator('.lab-tabs .chip', { hasText: 'Profile' }).click();
    await expect(page.locator('.lab-rec').first()).toContainText('830 wpm');
  });

  await test.step('a listening passage is spoken by the Lab, not the reader', async () => {
    await page.locator('.lab-tabs .chip', { hasText: 'Calibrate' }).click();
    await app.choose(page.locator('.lab-row .select').nth(1), 'recall');
    await app.choose(page.locator('.lab-config .select').first(), 'browser');
    await page.locator('.lab-row input[type=number]').nth(0).fill('300');
    await page.evaluate(() => { (speechSynthesis as any).spoken.length = 0; });
    await page.locator('.lab .btn', { hasText: 'Start calibration' }).click();
    await page.locator('.lab .btn', { hasText: 'Play passage' }).click();
    await page.locator('.lab-check legend').waitFor({ timeout: 15000 });
    const heard = (await page.evaluate(() => (speechSynthesis as any).spoken as string[])).join(' ');
    const q = await page.locator('.lab-check legend').innerText();
    const text = await page.evaluate((q) => window.__reader.passages.find((x: any) => x.question === q).text as string, q);
    expect(heard).toContain(text.split(' ').slice(0, 4).join(' '));
    expect((await app.state()).playing).toBe(false);
  });
});
