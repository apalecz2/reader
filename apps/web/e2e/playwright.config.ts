/* End-to-end journeys in the installed Google Chrome, against the built app on a real reader server.
 *   npm run build && npm run e2e -w @reader/web
 * Each spec file gets its own server and empty library (fixtures.ts). Speech and claude-runner are fakes.
 * The natural-voice journey (@gpu) needs WebGPU and the model files: E2E_GPU=1 to include it. */
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './specs',
  globalSetup: './global-setup.ts',
  outputDir: '../test-results',
  timeout: 90_000,
  expect: { timeout: 10_000 },
  fullyParallel: false, // the tests in a file are one journey, in order
  workers: process.env.CI ? 2 : undefined,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { outputFolder: '../playwright-report', open: 'never' }]] : [['list']],
  grepInvert: process.env.E2E_GPU ? undefined : /@gpu/,
  use: {
    channel: 'chrome',
    headless: true,
    viewport: { width: 1500, height: 900 },
    launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'], args: ['--enable-unsafe-webgpu', '--autoplay-policy=no-user-gesture-required'] },
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    { name: 'self', testIgnore: /cloud[\w-]*\.spec/ },
    // the cloud build, with accounts, against the server in cloud mode (cloud-server.ts)
    { name: 'cloud-build', testDir: '.', testMatch: /cloud\.setup\.ts/ },
    { name: 'cloud', testMatch: /cloud[\w-]*\.spec/, dependencies: ['cloud-build'] },
  ],
});
