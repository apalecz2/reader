import { defineProject } from 'vitest/config';

export default defineProject({
  // embedded Postgres (PGlite) takes a few seconds to start when several test files start it at once
  test: { name: 'server', environment: 'node', include: ['test/**/*.test.ts'], testTimeout: 30_000, hookTimeout: 30_000 },
});
