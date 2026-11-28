import { fileURLToPath } from 'node:url'
import { trustedClientIp } from '../src/server/http/client-address.ts'
import { loginKeyForProxy } from '../src/server/pilot/login-proxy-key.ts'
import { PILOT_DIRECT_COOKIE, noncanonicalPilotLogin, pilotLoginAttestation, pilotPublicHttps, pilotStaffCookieAllowed } from '../src/server/pilot/login-transport.ts'
import { defineConfig, type ProxyOptions } from 'vite'
import react from '@vitejs/plugin-react'
import { isPilotApiPath, PILOT_PROXY_PATHS, pilotForwardedHeaderNames } from './src/app/pilotProxyRules'

const webRoot = fileURLToPath(new URL('.', import.meta.url))
const contracts = fileURLToPath(new URL('../src/core/contracts/index.ts', import.meta.url))
const apiTarget = process.env.ARBIO_API_URL ?? 'http://localhost:8787'
const proxied = ['/api', '/media', '/webhooks', '/live']

/*
 * Codex's pilot service (scripts/arbio-pilot.ts, PILOT_PORT default 8801 on loopback) serves /workload and
 * /t/:token through its back-office API /api/pilot/* and the technician API /api/t/*. In production the main
 * server forwards them (src/server/http/pilot-proxy.ts); in dev this proxy does the same with the same rules:
 * the pilot's Host and Origin, its staff session under its own cookie name and path (the main browser
 * credential never goes to the pilot), and the standard
 * error body with 503 when the pilot is not running, the same request header allowlist and Authorization only on
 * the pilot's bearer integrations (src/app/pilotProxyRules.ts). Keep both in step.
 */
const pilotTarget = process.env.PILOT_URL ?? 'http://127.0.0.1:8801'
/** Headers the hop itself needs; the body streams through, so its length and framing stay. */
const HOP_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'cookie', 'origin'])

function pathOf(url: string | undefined): string | undefined {
  try {
    return new URL(url ?? '', 'http://dev.invalid').pathname
  } catch {
    return undefined
  }
}
const PILOT_BROWSER_COOKIE = 'arbio_pilot_staff'
const PILOT_COOKIE = 'arbio_staff'

function pilotProxy(): ProxyOptions {
  const pilotOrigin = new URL(pilotTarget).origin
  return {
    target: pilotTarget,
    changeOrigin: true,
    ws: false,
    xfwd: false,
    // A raw path like /api/pilot/../g/… matches the prefix but is the main guest namespace: never to the pilot.
    bypass(req) {
      const path = pathOf(req.url)
      return path !== undefined && isPilotApiPath(path) && !noncanonicalPilotLogin(path) ? undefined : false
    },
    configure(proxy) {
      proxy.on('proxyReq', (proxyReq, req) => {
        const allowed = new Set([...pilotForwardedHeaderNames(req.method ?? 'GET', pathOf(req.url) ?? ''), ...HOP_HEADERS])
        for (const name of proxyReq.getHeaderNames()) if (!allowed.has(name.toLowerCase())) proxyReq.removeHeader(name)
        if (req.method === 'POST' && pathOf(req.url) === '/api/pilot/login') {
          const publicHttps = pilotPublicHttps(process.env.PUBLIC_BASE_URL, req.socket)
          const forwarded = new Headers()
          for (const name of ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip']) {
            const value = req.headers[name]
            if (typeof value === 'string') forwarded.set(name, value)
          }
          const attestation = pilotLoginAttestation(loginKeyForProxy(pilotOrigin), trustedClientIp(req.socket.remoteAddress, forwarded), publicHttps)
          proxyReq.setHeader('x-arbio-login-peer', attestation ?? 'unavailable')
        }
        const pilotSession = (req.headers.cookie ?? '')
          .split(';')
          .map((part) => part.trim())
          .find((part) => part.startsWith(`${PILOT_BROWSER_COOKIE}=`))
        proxyReq.removeHeader('cookie')
        if (pilotSession && pilotStaffCookieAllowed(pathOf(req.url))) proxyReq.setHeader('cookie', `${PILOT_COOKIE}=${pilotSession.slice(PILOT_BROWSER_COOKIE.length + 1)}`)
        const origin = req.headers.origin
        const host = req.headers.host
        if (origin && host && (origin === `http://${host}` || origin === `https://${host}`)) proxyReq.setHeader('origin', pilotOrigin)
      })
      proxy.on('proxyRes', (proxyRes, req) => {
        const cookies = pilotStaffCookieAllowed(pathOf(req.url)) ? proxyRes.headers['set-cookie'] ?? [] : []
        const kept = cookies.flatMap((cookie) => {
          const [pair = '', ...attributes] = cookie.split(';')
          const at = pair.indexOf('=')
          const name = pair.slice(0,at).trim(), value = pair.slice(at+1).trim()
          if (at <= 0 || !(name === PILOT_COOKIE || name === PILOT_DIRECT_COOKIE && value === '')) return []
          const rest = attributes.map((a) => a.trim()).filter((a) => a && !/^(path|domain)\s*(=|$)/i.test(a))
          if (pilotPublicHttps(process.env.PUBLIC_BASE_URL, req.socket) && !rest.some(a => a.toLowerCase() === 'secure')) rest.push('Secure')
          return [[`${PILOT_BROWSER_COOKIE}=${value}`, 'Path=/api/pilot', ...rest].join('; ')]
        })
        if (kept.length) proxyRes.headers['set-cookie'] = kept
        else delete proxyRes.headers['set-cookie']
      })
      proxy.on('error', (_error, _req, res) => {
        if (!('writeHead' in res) || res.headersSent) return
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ error: { code: 'unavailable', message: 'This is not available right now. Please try again later.' } }))
      })
    },
  }
}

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
    // The pilot paths come first: the proxy takes the first matching prefix, and '/api' would match them too.
    proxy: Object.fromEntries([
      ...PILOT_PROXY_PATHS.map((path) => [path, pilotProxy()] as const),
      ...proxied.map((path) => [path, { target: apiTarget, changeOrigin: false, ws: path === '/live' }] as const),
    ]),
  },
  preview: { port: Number(process.env.WEB_PORT ?? 4173) },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    target: 'es2022',
  },
})
