import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/*.test.ts'],
    maxWorkers: '50%',
    testTimeout: 15000,
    execArgv: ['--max-old-space-size=2048'],
  },
});
