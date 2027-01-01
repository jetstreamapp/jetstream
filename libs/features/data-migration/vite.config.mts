/// <reference types='vitest' />
import { defineConfig } from 'vite';

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../../node_modules/.vite/libs/features/data-migration',
  resolve: { tsconfigPaths: true },
  test: {
    name: 'features-data-migration',
    watch: false,
    globals: true,
    environment: 'jsdom',
    include: ['{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
    reporters: ['default'],
    passWithNoTests: true,
    // The journeys through whole screens take several times longer on a busy CI machine
    testTimeout: 30_000,
    coverage: {
      reportsDirectory: '../../../coverage/libs/features/data-migration',
      provider: 'v8' as const,
    },
  },
}));
