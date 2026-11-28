import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const dir = (relative: string) => fileURLToPath(new URL(relative, import.meta.url))

export default defineConfig({
  resolve: {
    alias: {
      '@core': dir('./src/core'),
      '@adapters': dir('./src/adapters'),
      '@server': dir('./src/server'),
      '@shared': dir('./src/shared'),
      '@data': dir('./data'),
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'tests/**/*.test.ts', 'data/**/*.test.ts'],
    exclude: ['node_modules/**', 'web/**', 'live/**', 'var/**'],
    testTimeout: 15000,
  },
})
