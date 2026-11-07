import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    exclude: ['src/**/*.live.test.ts', '**/node_modules/**'],
    setupFiles: ['../../test-support/vendor-spawn-guard.ts'],
    environment: 'node',
  },
});
