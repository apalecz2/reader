/* Journey: the natural voice (Kokoro): in the browser on WebGPU (real model, real audio), from the
 * voice server if one runs, then unloading and reloading the model. Needs WebGPU and the model files
 * (tools/voice-assets/export.py); run with E2E_GPU=1, and READER_VOICE_URL for the server voice. */
import { test, expect, type App } from '../fixtures';
import type { Page } from '@playwright/test';

async function natural(page: Page, app: App, engineId: string, device: RegExp) {
  await app.setVoice({ engine: engineId });
  // load first (the model download), so the timing below is the engine's own
  await page.evaluate(() => window.__reader.pickEngine().prepare());
  await page.keyboard.press('v');
  const from = (await app.state()).index;
  await page.keyboard.press('Space');
  await page.waitForFunction((f) => window.__reader.reader.getState().index > f + 3, from, { timeout: 60000, polling: 200 });
  await page.waitForTimeout(2000);
  const info = await page.evaluate(() => { const e = window.__reader.engine(); return { id: e.id, device: e.status?.()?.device ?? '' }; });
  await page.keyboard.press('Space');
  const to = (await app.state()).index;
  await page.keyboard.press('v');
  expect(info.id).toBe(engineId);
  expect(info.device).toMatch(device);
  expect(to).toBeGreaterThan(from + 5);
}

test('natural voice: WebGPU and server voices drive the words; the model unloads and reloads @gpu', async ({ page, app }) => {
  await app.startWithEpub();
  const haveModels = await page.evaluate(() => fetch('/models/kokoro-timed-fp32.onnx', { method: 'HEAD' }).then((r) => r.ok).catch(() => false));
  test.skip(!haveModels, 'no model files: run tools/voice-assets/export.py');

  await test.step('the natural voice in the browser (WebGPU) drives the words', () => natural(page, app, 'kokoro-web', /WebGPU/));

  await test.step('the natural voice from the voice server drives the words (if it runs)', async () => {
    const up = await page.evaluate(() => fetch('/voice-api/api/status').then((r) => r.ok).catch(() => false));
    if (up) await natural(page, app, 'kokoro-server', /server/);
  });

  await test.step('the default voice is am_eric, and Automatic picks WebGPU on this device', async () => {
    expect(await page.evaluate(() => window.__reader.engine().voice?.())).toBe('am_eric');
    await app.setVoice({ engine: 'auto' });
    expect(await page.evaluate(() => window.__reader.pickEngine().id)).toBe('kokoro-web');
  });

  await test.step('the model unloads, reloads from this device with its progress shown, and only one loads at a time', async () => {
    const status = () => page.evaluate(() => { const st = window.__reader.pickEngine().status(); return { status: st.status, stage: st.stage, unloaded: !!st.unloaded, cached: !!st.cached }; });
    const holds = () => page.evaluate(() => window.__reader.pickEngine().holdsModel() as boolean);
    await app.setVoice({ engine: 'kokoro-web', enabled: true });
    await expect(page.locator('.voice-chip')).toContainText('Voice ready');
    await page.evaluate(() => window.__reader.pickEngine().unload());
    expect(await status()).toMatchObject({ status: 'idle', unloaded: true });
    expect(await holds()).toBe(false);
    await expect(page.locator('.voice-chip')).toContainText('unloaded');
    const stored = (await status()).cached; // a private context has no room to store the 325 MB model
    const seen = new Set<string>();
    const watch = setInterval(() => { status().then((s) => s.stage && seen.add(s.stage)).catch(() => {}); }, 50);
    await page.evaluate(() => { void window.__reader.pickEngine().prepare(); });
    await expect(page.locator('.voice-loading')).toContainText('Loading the natural voice');
    await expect(page.locator('.voice-chip[data-phase=loading]')).toHaveCount(1);
    await page.waitForSelector('.voice-chip[data-phase=ready]', { timeout: 60000 });
    clearInterval(watch);
    expect((await status()).status).toBe('ready');
    expect(seen.has('download'), [...seen].join(' → ')).toBe(!stored);
    await app.setVoice({ engine: 'kokoro-wasm' });
    await page.evaluate(() => window.__reader.pickEngine().prepare());
    await app.setVoice({ engine: 'kokoro-web' });
    expect((await status()).status, 'loading a second model unloads the first').toBe('idle');
    expect(await holds()).toBe(false);
    await app.setVoice({ engine: 'auto', enabled: false });
  });
});
