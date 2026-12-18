/* Before the cloud journeys: build the app as the cloud build (accounts on), into dist-cloud. */
import { execSync } from 'node:child_process';
import { test as setup } from '@playwright/test';
import { SUPABASE_URL } from './cloud';
import { web } from './fixtures';

setup('build the cloud app', () => {
  setup.setTimeout(180_000);
  execSync('npx vite build --outDir dist-cloud', {
    cwd: web, stdio: 'inherit',
    env: { ...process.env, VITE_SUPABASE_URL: SUPABASE_URL, VITE_SUPABASE_ANON_KEY: 'e2e-anon', VITE_API_URL: '/api', VITE_VOICE_SERVER: 'off' },
  });
});
