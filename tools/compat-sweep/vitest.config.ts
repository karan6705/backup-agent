import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['*.test.ts'],
    setupFiles: ['../../test-support/vendor-spawn-guard.ts'],
    environment: 'node',
  },
});
