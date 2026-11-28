import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const webRoot = fileURLToPath(new URL('.', import.meta.url))
const contracts = fileURLToPath(new URL('../src/core/contracts/index.ts', import.meta.url))
const apiTarget = process.env.ARBIO_API_URL ?? 'http://localhost:8787'
const proxied = ['/api', '/media', '/webhooks', '/live']

export default defineConfig({
  root: webRoot,
  plugins: [react()],
  resolve: {
    // Only the contract (types, ROUTES and a few pure helpers) may reach the bundle, never server code.
    alias: [{ find: /^@core\/contracts$/, replacement: contracts }],
  },
  server: {
    port: Number(process.env.WEB_PORT ?? 5173),
    strictPort: false,
    proxy: Object.fromEntries(
      proxied.map((path) => [path, { target: apiTarget, changeOrigin: false, ws: path === '/live' }]),
    ),
  },
  preview: { port: Number(process.env.WEB_PORT ?? 4173) },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
})
