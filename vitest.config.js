import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    testTimeout: 15000,
    hookTimeout: 30000,
    setupFiles: ['./tests/setup.js'],
    sequence: { concurrent: false },
    // Every file drops and recreates the one test database (tests/setup.js),
    // so files must run one at a time; on a machine with many cores vitest
    // would otherwise run them in parallel and they collide.
    fileParallelism: false,
  },
});
