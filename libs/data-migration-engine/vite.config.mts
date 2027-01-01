/// <reference types='vitest' />
import { defineConfig } from 'vite';

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/libs/data-migration-engine',
  resolve: { tsconfigPaths: true },
  test: {
    name: 'data-migration-engine',
    watch: false,
    globals: true,
    environment: 'node',
    include: ['{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
    reporters: ['default'],
    passWithNoTests: true,
    // The large simulated migrations take a few seconds each, and several times that on a busy CI machine
    testTimeout: 30_000,
    coverage: {
      reportsDirectory: '../../coverage/libs/data-migration-engine',
      provider: 'v8' as const,
    },
  },
}));
