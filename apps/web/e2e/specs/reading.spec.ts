/* Journey: reading an EPUB: the focal word and the page beside it, playing, moving around, and the
 * reading options (chunks, word style, guided scroll, speed training). */
import { test, expect } from '../fixtures';

test('reading: an EPUB, from the first word through the reading options', async ({ page, app }) => {
  const frame = app.frame();
  await app.startWithEpub();

  await test.step('the default Read layout opens its panels, with Chapters in the side bar', async () => {
    const tabs = await page.locator('.dv-tab').allInnerTexts();
    expect(['Focal Reader', 'Original'].every((t) => tabs.some((x) => x.includes(t))), tabs.join(', ')).toBe(true);
    expect(tabs.some((t) => /Library|Controls|Chapters/.test(t)), tabs.join(', ')).toBe(false);
    await expect(page.locator('.sidebar.open [data-view="chapters"]:not([hidden])')).toHaveCount(1);
  });

  await test.step('the EPUB opens on its first word, with its chapters and no clean-up', async () => {
    expect((await app.state()).words).toBeGreaterThan(100);
    expect(await app.word()).toBe('Alpha');
    await expect(page.locator('.sidebar .toc-item')).toHaveCount(3);
    await expect(page.locator('.session-pickers .chain-link.on')).toHaveCount(0);
  });

  await test.step('the top bar offers to add a clean-up and a recording, each opening its view', async () => {
    await page.locator('.session-pickers .btn', { hasText: 'Add clean-up' }).click();
    await expect(page.locator('.sidebar.open [data-view="review"]:not([hidden])')).toHaveCount(1);
    await page.locator('.session-pickers .btn', { hasText: 'Add recording' }).click();
    await expect(page.locator('.speech h3', { hasText: 'New recording' })).toBeVisible();
    await page.locator('.activity', { hasText: 'Chapters' }).click();
  });

  await test.step('the original page highlights the current word', async () => {
    await expect(frame.locator('.w.cur').first()).toHaveText('Alpha');
  });

  await test.step('RSVP plays and pauses, and the page highlight follows', async () => {
    await page.keyboard.press('9'); // 900 wpm
    await page.keyboard.press('Space');
    await page.waitForTimeout(1200);
    await page.keyboard.press('Space');
    const s = await app.state();
    expect(s.playing).toBe(false);
    expect(s.index).toBeGreaterThan(5);
    await expect(frame.locator('.w.cur').first()).toHaveText(await app.word());
  });

  await test.step('next chapter (]) and next sentence (Shift+→)', async () => {
    await page.keyboard.press(']');
    await expect(page.locator('.chapter-title')).toContainText('Beta');
    const before = (await app.state()).index;
    await page.keyboard.press('Shift+ArrowRight');
    expect((await app.state()).index).toBeGreaterThan(before);
  });

  await test.step('clicking a word on the page moves the reader', async () => {
    await frame.locator('.w', { hasText: 'Another' }).nth(2).click();
    await expect.poll(app.word).toBe('Another');
  });

  await test.step('chunks show several words with bold starts, and RSVP steps a chunk at a time', async () => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await app.setReader({ chunkSize: 3, chunkPhrase: false, fixation: 'bold' });
    await app.go(await app.idxOf('has'));
    await expect(page.locator('.word')).toContainText('has several ordinary');
    expect(await page.locator('.word b').count()).toBeGreaterThanOrEqual(3);
    await page.keyboard.press('6'); // 600 wpm
    const steps: number[] = [];
    let prev = (await app.state()).index;
    await page.keyboard.press('Space');
    for (let t = 0; t < 120 && steps.length < 4; t++) {
      const i = (await app.state()).index;
      if (i !== prev) { steps.push(i - prev); prev = i; }
      await page.waitForTimeout(20);
    }
    await page.keyboard.press('Space');
    expect(steps.length, steps.join(',')).toBeGreaterThanOrEqual(2);
    expect(steps.filter((d) => d > 1).length, steps.join(',')).toBeGreaterThanOrEqual(steps.length / 2);
  });

  await test.step('guided scroll highlights the current chunk, follows playback and takes clicks', async () => {
    await page.keyboard.press('g');
    await page.locator('.sv-text span.cur').first().waitFor();
    const curI = async () => +(await page.locator('.sv-text span.cur').first().getAttribute('data-i'))!;
    const near = async () => { const i = (await app.state()).index, c = await curI(); return c <= i && i - c < 3; };
    expect(await near()).toBe(true);
    const from = (await app.state()).index;
    await page.keyboard.press('Space');
    await page.waitForFunction((f) => window.__reader.reader.getState().index > f + 5, from, { timeout: 5000 });
    await page.keyboard.press('Space');
    expect(await near()).toBe(true);
    const target = page.locator('.sv-text span', { hasText: 'follows' }).nth(3);
    const ti = +(await target.getAttribute('data-i'))!;
    await target.click();
    expect((await app.state()).index).toBe(ti);
    await page.keyboard.press('g');
    await app.setReader({ chunkSize: 1, fixation: 'pivot' });
  });

  await test.step('speed training starts at its first pace', async () => {
    await app.setReader({ speedRamp: { on: true, from: 325, to: 400, minutes: 10 } });
    expect(await page.evaluate(() => window.__reader.settings.getState().settings.reader.wpm)).toBe(325);
    await app.setReader({ speedRamp: { on: false, from: 325, to: 400, minutes: 10 } });
  });
});
