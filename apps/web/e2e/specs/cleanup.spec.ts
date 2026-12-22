/* Journey: cleaning up a book: run the rules, review the marks, see reading skip and reword them,
 * then an AI clean through (fake) claude-runner and one through your own AI chat, each its own clean-up. */
import { test, expect } from '../fixtures';

test('clean-up: rules, review, reading with the marks, AI and chat clean-ups', async ({ page, app, runner }) => {
  const frame = app.frame();
  const picker = page.locator('.session-pickers .select[aria-label="Clean-up"]');
  await app.startWithEpub();
  await frame.locator('.w.cur').first().waitFor();

  await test.step('running the rules makes a Rules clean-up marking the page number, URL and abbreviation', async () => {
    await app.palette('run the rules');
    await page.waitForFunction(() => (window.__reader.clean.getState().map?.counts().pending ?? 0) >= 3, null, { timeout: 10000 });
    expect(await page.evaluate(() => window.__reader.clean.getState().cleanup?.origin)).toBe('rules');
    await expect(page.locator('.session-pickers .chain-link').first(), 'the top bar links the book to it').toHaveClass(/ on/);
  });

  await test.step('the Process layout opens the review; selecting a mark shows it on the page', async () => {
    await app.palette('layout process');
    await page.locator('.mark-row').first().waitFor();
    await expect(page.locator('.sidebar.open [data-view="review"]:not([hidden])')).toHaveCount(1);
    await page.locator('.mark-row', { hasText: 'e.g.' }).click();
    await frame.locator('.w.msel').first().waitFor();
    expect(await frame.locator('.w.mk4').count()).toBeGreaterThanOrEqual(1);
    expect(await frame.locator('.w.mk1').count()).toBeGreaterThanOrEqual(1);
  });

  await test.step('reword a mark, accept all, undo, accept again; the apply toggle works', async () => {
    const abbr = page.locator('.mark-row', { hasText: 'e.g.' });
    await abbr.locator('.mark-say input').fill('for instance');
    await abbr.locator('.mark-say input').press('Enter');
    await page.locator('.review-bulk .btn', { hasText: 'Accept' }).click();
    const c = await app.clean();
    expect(c.accepted).toBeGreaterThanOrEqual(3);
    expect(c).toMatchObject({ pending: 0, say: 1 });
    expect(c.plan).toBeGreaterThanOrEqual(1);
    expect(await frame.locator('.w.mk2').count(), 'accepted marks change on the page').toBeGreaterThanOrEqual(1);
    expect(await frame.locator('.w.mk5').count()).toBeGreaterThanOrEqual(1);
    await page.locator('.review').press('u');
    expect((await app.clean()).pending, 'undo').toBeGreaterThanOrEqual(1);
    await page.locator('.review-bulk .btn', { hasText: 'Accept' }).click();
    const toggle = page.locator('.review-foot .apply-toggle input');
    await toggle.uncheck();
    expect(await page.evaluate(() => window.__reader.settings.getState().settings.clean.apply)).toBe(false);
    await toggle.check();
    expect(await page.evaluate(() => window.__reader.settings.getState().settings.clean.apply)).toBe(true);
  });

  await test.step('RSVP skips accepted marks', async () => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur()); // Space would press the focused button
    const i42 = await app.idxOf('42'), iUrl = await app.idxOf('https://example.org/notes');
    await app.go(i42 - 5);
    await page.keyboard.press('9'); // 900 wpm
    const seen = new Set<number>();
    await page.keyboard.press('Space');
    for (let t = 0; t < 200 && Math.max(0, ...seen) <= iUrl + 2; t++) { seen.add((await app.state()).index); await page.waitForTimeout(15); }
    await page.keyboard.press('Space');
    expect(Math.max(...seen)).toBeGreaterThan(iUrl);
    expect(seen.has(i42), 'saw the page number').toBe(false);
    expect(seen.has(iUrl), 'saw the URL').toBe(false);
  });

  await test.step('read aloud speaks the edited rewording', async () => {
    await app.setVoice({ engine: 'browser' });
    await app.go((await app.idxOf('Some')) - 1);
    await page.evaluate(() => { (speechSynthesis as any).spoken.length = 0; });
    await page.keyboard.press('v');
    await page.keyboard.press('Space');
    await page.waitForFunction(() => (speechSynthesis as any).spoken.join(' ').includes('ravens'), null, { timeout: 5000 });
    if ((await app.state()).playing) await page.keyboard.press('Space');
    await page.keyboard.press('v');
    const said = (await page.evaluate(() => (speechSynthesis as any).spoken as string[])).join(' ');
    expect(said).toContain('for instance');
    expect(said).not.toContain('e.g.');
  });

  let rulesId = '';
  await test.step('the clean-up’s edits are saved on the server', async () => {
    await page.waitForFunction(() => window.__reader.clean.getState().save === 'saved', null, { timeout: 10000 });
    rulesId = await page.evaluate(() => window.__reader.clean.getState().cleanup?.id);
    const saved = await page.evaluate((id) => fetch(`/api/v1/cleanups/${id}`).then((r) => r.json()), rulesId);
    expect(saved.rev).toBeGreaterThan(1);
    expect(saved.map.marks.filter((m: any) => m.status === 'accepted').length).toBeGreaterThanOrEqual(3);
  });

  await test.step('an AI clean runs on the server through claude-runner, into a new clean-up the picker follows', async () => {
    const calls0 = runner.calls.length;
    await page.waitForFunction(() => window.__reader.clean.getState().profiles.some((p: any) => p.id === 'runner-haiku' && p.ready), null, { timeout: 10000 });
    await expect(page.locator('.review-line'), 'the setup is folded while there are marks to review').toHaveCount(0);
    await page.locator('.review-run .adv-toggle').click();
    await app.choose(page.locator('.review-line .select[aria-label="AI to use"]'), 'runner-haiku');
    await app.choose(page.locator('.review-line .select[aria-label="Where the marks go"]'), 'new');
    await page.locator('.review-line .btn', { hasText: 'Clean up with AI' }).click();
    // the Rules run left a "Done" too: wait for this run's, in a clean-up other than the Rules one
    await page.waitForFunction((rid) => { const c = window.__reader.clean.getState(); return c.cleanup?.id !== rid && !c.run.running && c.run.label !== 'Rules' && c.run.msg.startsWith('Done'); }, rulesId, { timeout: 15000 });
    const ai = await page.evaluate(() => { const c = window.__reader.clean.getState(); return { id: c.cleanup?.id, origin: c.cleanup?.origin, captions: c.map.list().filter((m: any) => m.category === 'caption').length }; });
    expect(ai.id).not.toBe(rulesId);
    expect(ai).toMatchObject({ origin: 'ai', captions: 1 });
    expect(runner.calls.length).toBeGreaterThan(calls0);
    expect(runner.calls[calls0]).toMatchObject({ profile: 'reader-clean', model: 'haiku' });
    await expect(picker).toHaveAttribute('data-value', ai.id);
    await page.locator('.mark-row').first().click();
    await page.locator('.review').press('r');
    expect((await app.clean()).rejected, 'reject with r').toBe(1);
  });

  const backToRules = async () => {
    await app.choose(picker, rulesId);
    await page.waitForFunction((id) => window.__reader.clean.getState().cleanup?.id === id && !!window.__reader.clean.getState().map, rulesId, { timeout: 10000 });
  };

  await test.step('switching back loads the Rules clean-up, and the choice is remembered for the book', async () => {
    await backToRules();
    const c = await app.clean();
    expect(c.accepted).toBeGreaterThanOrEqual(3);
    expect(c.pending).toBe(0);
    expect(await page.evaluate(() => window.__reader.session.getState().cleanupId)).toBe(rulesId);
    expect(new URL(page.url()).searchParams.get('c')).toBe(rulesId);
  });

  await test.step('your own AI chat: the prompt follows the options; a pasted reply imports as marks to review', async () => {
    await page.locator('.review-run .adv-toggle').click();
    await page.locator('.review-note .btn.link', { hasText: 'Use your own AI chat' }).click();
    await page.locator('.chat-card').waitFor({ timeout: 5000 });
    const prompt = () => page.locator('.chat-prompt').innerText();
    const standard = await prompt();
    await page.locator('.chat-preset', { hasText: 'Just page clutter' }).click();
    const minimal = await prompt();
    await page.locator('.chat-cat', { hasText: 'Index' }).locator('button', { hasText: 'Skip' }).click();
    const custom = await prompt();
    expect(standard).toContain('E2E Test Book');
    expect(standard).toContain('- abbreviation:');
    expect(minimal).not.toContain('- index:');
    expect(custom).toContain('- index:');
    await expect(page.locator('.chat-card .review-note', { hasText: 'Custom' })).toHaveCount(1);
    await page.locator('.chat-tabs .chip', { hasText: 'Import' }).click();
    await page.locator('.chat-reply').fill('Sure!\n```json\n{"format":"reader-cleanup","done":true,"marks":[\n' +
      '{"action":"say","category":"spoken","text":"several ordinary words","before":"Beta paragraph 2 has","say":"a few plain words","reason":"test"},\n' +
      '{"action":"skip","category":"caption","text":"Not in this book at all"},\n]}\n```');
    await page.waitForFunction(() => /1<\/b> placed/.test(document.querySelector('.chat-preview')?.innerHTML ?? ''), null, { timeout: 5000 });
    await expect(page.locator('.chat-unplaced summary')).toContainText('1');
    await page.locator('.chat-import .btn.primary').click();
    await page.waitForFunction((id) => { const c = window.__reader.clean.getState(); return c.cleanup && c.cleanup.id !== id && c.map?.size === 1; }, rulesId, { timeout: 10000 });
    const mark = await page.evaluate(() => {
      const c = window.__reader.clean.getState(); const m = c.map.list()[0];
      return { name: c.cleanup.name as string, say: m.say, source: m.source, status: m.status, text: window.__reader.reader.getState().book.words.slice(m.w0, m.w1).join(' ') };
    });
    expect(mark).toMatchObject({ say: 'a few plain words', source: 'chat', status: 'pending', text: 'several ordinary words,' });
    expect(mark.name.startsWith('AI chat')).toBe(true);
    await expect(page.locator('.chat-card')).toHaveCount(0);
    await expect(page.locator('.mark-row .mark-src').first()).toHaveText('your AI');
    await backToRules();
  });

  await test.step('the library lists the book’s clean-ups', async () => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press('h');
    await page.locator('.library-page').waitFor();
    const docs = await app.docs();
    expect(docs[0].cleanups.length).toBe(3);
  });
});
