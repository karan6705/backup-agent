import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['src/**/*.live.test.ts', '**/node_modules/**'],
    setupFiles: ['../../test-support/vendor-spawn-guard.ts', './src/__tests__/patient-waits.ts'],
    environment: 'node',
    // Real git and stand-in agents, files in parallel: room for a busy machine.
    testTimeout: 30_000,
    server: {
      deps: {
        // Run our own packages through vitest too, so a test's module mocks
        // (claude-credentials.test.ts records every file opened) see inside them.
        inline: [/@agent-rooms\//],
      },
    },
  },
});
