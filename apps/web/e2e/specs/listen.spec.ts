/* Journey: listening with a browser voice, on a server whose voice server is set up but not running
 * (a mismatched configuration): the words still follow the voice, and the app says why the natural
 * voice isn't in use instead of failing. */
import { test, expect } from '../fixtures';

// a port nothing listens on: the reader server proxies /voice-api there and gets refused
test.use({ serverEnv: { READER_VOICE_URL: 'http://127.0.0.1:9' } });

test('listen: read aloud with a browser voice, and a voice server that isn’t running', async ({ page, app }) => {
  await app.startWithEpub();

  await test.step('read aloud drives the words, with no pace readout while the voice keeps the set pace', async () => {
    await app.setVoice({ engine: 'browser' });
    await page.keyboard.press('v');
    const from = (await app.state()).index;
    await page.keyboard.press('Space');
    await page.waitForFunction((f) => window.__reader.reader.getState().index > f + 5, from, { timeout: 5000 });
    await page.keyboard.press('Space');
    expect(await page.evaluate(() => (speechSynthesis as any).spoken.length)).toBeGreaterThanOrEqual(1);
    await expect(page.locator('.pace')).toBeHidden();
    await page.keyboard.press('v');
  });

  await test.step('the reader server reports the voice server as offline (502, not the 503 of a loading model)', async () => {
    const r = await page.evaluate(() => fetch('/voice-api/api/status').then(async (r) => ({ code: r.status, body: await r.json() })));
    expect(r.code).toBe(502);
    expect(r.body.status).toBe('offline');
    expect(r.body.error).toContain('http://127.0.0.1:9');
  });

  await test.step('the Voice view says why the natural voice is unavailable, and offers to look again', async () => {
    await app.setVoice({ engine: 'browser', enabled: true });
    await page.locator('.activity[aria-label="Voice"]').click();
    const view = page.locator('.sidebar.open [data-view="voice"]:not([hidden])');
    await expect(view).toHaveCount(1);
    await expect(view.locator('.vp-state')).toBeVisible();
    const look = view.locator('.btn', { hasText: 'Look for a natural voice' });
    await expect(look).toBeVisible();
    await look.click(); // rechecks the sources; nothing changes, and nothing breaks
    await expect(look).toBeVisible();
    await app.setVoice({ engine: 'auto', enabled: false });
  });
});
