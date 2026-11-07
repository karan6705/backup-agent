import { defineConfig } from 'vitest/config';

/** The live suite: real vendor CLIs, the owner's own logins. Never in CI. */
export default defineConfig({
  test: {
    include: ['src/**/*.live.test.ts'],
    environment: 'node',
    env: { LIVE_TESTS: '1' },
    setupFiles: ['../../test-support/vendor-spawn-guard.ts'],
    fileParallelism: false,
    testTimeout: 180_000,
    server: { deps: { inline: [/@agent-rooms\//] } },
  },
});
