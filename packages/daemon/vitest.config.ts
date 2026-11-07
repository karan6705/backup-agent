import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['src/**/*.live.test.ts', '**/node_modules/**'],
    setupFiles: ['../../test-support/vendor-spawn-guard.ts'],
    environment: 'node',
    server: {
      deps: {
        // Run our own packages through vitest too, so a test's module mocks
        // (claude-credentials.test.ts records every file opened) see inside them.
        inline: [/@agent-rooms\//],
      },
    },
  },
});
