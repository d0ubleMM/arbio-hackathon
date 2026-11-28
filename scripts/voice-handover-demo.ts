import { randomBytes, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createAdaptorServer } from '@hono/node-server'
import { Hono } from 'hono'
import { setCookie } from 'hono/cookie'
import { build } from 'vite'
import { createVoiceHandoverDemo } from '../src/server/voice-handover/demo-engine'
import { createVoiceCallRoutes } from '../src/server/voice-handover/routes'

const hostname = '127.0.0.1'
const requestedPort = Number(process.env.VOICE_DEMO_PORT ?? 8798)
if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) throw new Error('Invalid VOICE_DEMO_PORT')
let host = hostname + ':' + requestedPort
let origin = 'http://' + host
const root = fileURLToPath(new URL('../', import.meta.url))
const fixture = createVoiceHandoverDemo()
const app = new Hono()

// A production Vite build in memory serves only the browser bundle. Never expose the checkout or .env.
const entry = 'virtual:arbio-voice-demo'
const compiled = await build({
  root, configFile: false, envFile: false, publicDir: false, logLevel: 'error',
  oxc: { jsx: { runtime: 'automatic' } },
  plugins: [{
    name: 'voice-demo-entry',
    resolveId(id) { if (id === entry) return '\0' + entry },
    load(id) {
      if (id !== '\0' + entry) return
      return `
        import { createElement } from 'react'
        import { createRoot } from 'react-dom/client'
        import { VoiceHandover } from '/web/src/voice/VoiceHandover.tsx'
        const element = document.querySelector('#call')
        const fragment = new URLSearchParams(location.hash.slice(1))
        async function mount() {
          const guest = location.pathname === '/guest'
          const token = guest ? fragment.get('token') : undefined
          if (guest && !token) throw Error('Öffne den Gastlink aus dem Terminal.')
          if (!guest && fragment.has('join')) {
            const login = await fetch('/demo/session', {
              method: 'POST', headers: { Authorization: 'Bearer ' + fragment.get('join') },
              credentials: 'same-origin', cache: 'no-store',
            })
            history.replaceState(null, '', '/staff')
            if (!login.ok) throw Error('Der Anmeldelink ist ungültig oder abgelaufen. Starte die lokale Demo für einen neuen Link erneut.')
          }
          createRoot(element).render(createElement(VoiceHandover, {
            caseId: element.dataset.case, language: element.lang, token,
          }))
        }
        mount().catch(err => { element.textContent = err.message })
      `
    },
  }],
  build: {
    write: false, assetsInlineLimit: 0, modulePreload: false, sourcemap: false,
    rolldownOptions: { input: entry, output: { entryFileNames: 'assets/demo.js' } },
  },
})
const bundles = Array.isArray(compiled) ? compiled : [compiled]
const styles: string[] = []
for (const bundle of bundles) {
  if (!('output' in bundle)) throw new Error('Unexpected Vite watch mode')
  for (const item of bundle.output) {
    const path = '/' + item.fileName
    const bytes = item.type === 'chunk' ? item.code : item.source
    const mime = path.endsWith('.css') ? 'text/css' : path.endsWith('.js') ? 'text/javascript' : 'application/octet-stream'
    if (path.endsWith('.css')) styles.push(path)
    app.get(path, ctx => new Response(typeof bytes === 'string' ? bytes : Uint8Array.from(bytes), {
      headers: { 'content-type': mime, 'cache-control': 'no-store' },
    }))
  }
}

const headers = new Hono()
headers.use('*', async (ctx, next) => {
  // Literal Host check covers DNS rebinding even for non-browser clients and GET requests.
  if (ctx.req.header('host') !== host) return ctx.body(null, 403)
  if (ctx.req.header('sec-fetch-site') === 'cross-site' && ctx.req.method !== 'GET') return ctx.body(null, 403)
  ctx.header('Cache-Control', 'private, no-store')
  ctx.header('Referrer-Policy', 'no-referrer')
  ctx.header('X-Content-Type-Options', 'nosniff')
  ctx.header('Permissions-Policy', 'microphone=(self), camera=()')
  ctx.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'")
  await next()
})
const html = (content: string, module = false) => `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Arbio · Servicegespräch</title>${styles.map(path => '<link rel="stylesheet" href="' + path + '">').join('')}</head>
<body>${content}${module ? '<script type="module" src="/assets/demo.js"></script>' : ''}</body></html>`
const callPage = html('<div id="call" lang="de" data-case="' + fixture.caseId + '"></div>', true)
app.get('/', ctx => ctx.html(html('<main><h1>Arbio · Servicegespräch</h1><p>Ein Wasserhahn tropft weiter, obwohl der Gast ihn geschlossen hat. Öffne die beiden Links aus dem Terminal in getrennten Tabs, um das Gespräch als Gast und als Serviceteam zu führen.</p></main>')))
app.get('/guest', ctx => ctx.html(callPage))
app.get('/staff', ctx => {
  // The one-use secret stays in the fragment, so this shell must also load for the initial visit.
  return ctx.html(callPage)
})

const bootstrap = randomBytes(32).toString('base64url')
const deadline = Date.now() + 10 * 60_000
let bootstrapOpen = true
app.post('/demo/session', ctx => {
  const credential = ctx.req.header('authorization')?.slice(7) ?? ''
  const supplied = Buffer.from(credential)
  const expected = Buffer.from(bootstrap)
  if (ctx.req.header('origin') !== origin || !ctx.req.header('authorization')?.startsWith('Bearer ') ||
    !bootstrapOpen || Date.now() >= deadline || supplied.length !== expected.length || !timingSafeEqual(expected, supplied)) {
    return ctx.body(null, 403)
  }
  bootstrapOpen = false
  setCookie(ctx, 'arbio_staff', fixture.staffSession, { httpOnly: true, sameSite: 'Strict', path: '/', maxAge: 4 * 3600 })
  return ctx.body(null, 204)
})
app.route('/', createVoiceCallRoutes(fixture, fixture.redactor))
headers.route('/', app)
const server = createAdaptorServer({ fetch: headers.fetch })
server.on('listening', () => {
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Unexpected demo address')
  host = hostname + ':' + address.port
  origin = 'http://' + host
  // Intentional one-time terminal handoff. No request, cookie, or transcript logging.
  console.log('Arbio · lokale Demo\nGast   ' + origin + '/guest#token=' + fixture.guestToken +
    '\nTeam   ' + origin + '/staff#join=' + bootstrap + '\nDer Teamlink gilt einmalig für 10 Minuten.')
})
let triedFallback = false
server.on('error', error => {
  if ('code' in error && error.code === 'EADDRINUSE' && !process.env.VOICE_DEMO_PORT && !triedFallback) {
    triedFallback = true
    console.error('Port 8798 ist belegt. Die Demo verwendet einen freien lokalen Port.')
    server.listen(0, hostname)
    return
  }
  console.error('Die lokale Demo konnte auf dem angegebenen Port nicht starten.')
  process.exitCode = 1
})
server.listen(requestedPort, hostname)
