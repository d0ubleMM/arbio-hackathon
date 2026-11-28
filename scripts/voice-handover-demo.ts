import { randomBytes, timingSafeEqual } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createAdaptorServer } from '@hono/node-server'
import { Hono } from 'hono'
import { createMiddleware } from 'hono/factory'
import { setCookie } from 'hono/cookie'
import { build } from 'vite'
import { streamGradiumReply } from '../src/adapters/gradium/guest-speech'
import { createVoiceHandoverDemo } from '../src/server/voice-handover/demo-engine'
import { createVoiceCallRoutes } from '../src/server/voice-handover/routes'

const hostname = '127.0.0.1'
const requestedPort = Number(process.env.VOICE_DEMO_PORT ?? 8798)
if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) throw new Error('Invalid VOICE_DEMO_PORT')
let host = hostname + ':' + requestedPort
let origin = 'http://' + host
const root = fileURLToPath(new URL('../', import.meta.url))
const language = process.env.VOICE_DEMO_LANGUAGE === 'en' ? 'en' : 'de'
const fixture = createVoiceHandoverDemo({ language })
const apiKey = process.env.GRADIUM_API_KEY?.trim()
const speech = apiKey ? { apiKey, voiceId: process.env.GRADIUM_VOICE_ID?.trim() || undefined } : undefined
const logger = { info() {}, warn() {}, error() {} }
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
        import { createElement, Fragment, useEffect, useState } from 'react'
        import { createRoot } from 'react-dom/client'
        import { VoiceHandover } from '/web/src/voice/VoiceHandover.tsx'
        import { GuestVoicePlayback } from '/web/src/voice/GuestVoicePlayback.tsx'
        function DemoGuest(props) {
          const [view, setView] = useState(null)
          useEffect(() => {
            const controller = new AbortController()
            let timer
            async function update() {
              try {
                const path = '/api/g/' + encodeURIComponent(props.token) + '/cases/' + encodeURIComponent(props.caseId) + '/demo-replies'
                const response = await fetch(path, { cache: 'no-store', signal: controller.signal })
                if (!response.ok) throw Error()
                const result = await response.json()
                if (!controller.signal.aborted) setView(result)
              } catch {
                if (!controller.signal.aborted) setView(previous => previous && { ...previous, available: false, handledBy: 'team' })
              } finally {
                if (!controller.signal.aborted) timer = setTimeout(update, 800)
              }
            }
            void update()
            return () => { controller.abort(); clearTimeout(timer) }
          }, [props.token, props.caseId])
          const message = view?.messages.findLast(m => m.from === 'assistant')
          return createElement(Fragment, null,
            message && createElement('p', { className: 'demo-assistant-reply', 'aria-live': 'polite' }, message.text),
            createElement(GuestVoicePlayback, { ...props, messages: view?.messages ?? [],
              handledBy: view?.handledBy ?? 'team', available: view?.available === true }))
        }
        const element = document.querySelector('#call')
        const fragment = new URLSearchParams(location.hash.slice(1))
        async function mount() {
          const guest = location.pathname === '/guest'
          const token = guest ? fragment.get('token') : undefined
          if (guest && !token) throw Error(element.lang === 'de' ? 'Öffne den Gastlink aus dem Terminal.' : 'Open the guest link printed in the terminal.')
          if (!guest && fragment.has('join')) {
            const login = await fetch('/demo/session', {
              method: 'POST', headers: { Authorization: 'Bearer ' + fragment.get('join') },
              credentials: 'same-origin', cache: 'no-store',
            })
            history.replaceState(null, '', '/staff')
            if (!login.ok) throw Error(element.lang === 'de' ? 'Der Anmeldelink ist ungültig oder abgelaufen. Starte die lokale Demo für einen neuen Link erneut.' : 'This sign-in link is invalid or expired. Restart the local demo for a new one.')
          }
          createRoot(element).render(createElement(guest ? DemoGuest : VoiceHandover, {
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
  ctx.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self' blob: data:; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'")
  await next()
})
const html = (content: string, module = false) => `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Arbio · ${language === 'de' ? 'Servicegespräch' : 'Guest service'}</title>${styles.map(path => '<link rel="stylesheet" href="' + path + '">').join('')}</head>
<body>${content}${module ? '<script type="module" src="/assets/demo.js"></script>' : ''}</body></html>`
const callPage = html('<div id="call" lang="' + language + '" data-case="' + fixture.caseId + '"></div>', true)
const intro = language === 'de'
  ? '<main><h1>Arbio · Servicegespräch</h1><p>Ein Wasserhahn tropft weiter, obwohl der Gast ihn geschlossen hat. Öffne die beiden Links aus dem Terminal in getrennten Tabs, um das Gespräch als Gast und als Serviceteam zu führen.</p></main>'
  : '<main><h1>Arbio · Guest service</h1><p>The tap keeps dripping even after the guest closed it. Open the two links from the terminal in separate tabs to join as the guest and the service team.</p></main>'
app.get('/', ctx => ctx.html(html(intro)))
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
const requireDemoGuest = createMiddleware(async (ctx, next) => {
  if (ctx.req.header('sec-fetch-site') === 'cross-site') return ctx.body(null, 403)
  const access = fixture.tokens.verifyGuestToken(ctx.req.param('token') ?? '')
  if (!access) return ctx.body(null, 401)
  if (access.reservationId !== fixture.reservationId || ctx.req.param('caseId') !== fixture.caseId) return ctx.body(null, 404)
  await next()
})
const demoCase = '/api/g/:token/cases/:caseId'
app.get(demoCase + '/demo-replies', requireDemoGuest, ctx => {
  const { messages, language, handledBy } = fixture.speechView()
  return ctx.json({ messages, language, handledBy, available: Boolean(speech) })
})
app.get(demoCase + '/messages/:messageId/speech', requireDemoGuest, async ctx => {
  const view = fixture.speechView()
  if (view.handledBy !== 'assistant') return ctx.body(null, 409)
  const message = view.messages.find(m => m.from === 'assistant' && m.id === ctx.req.param('messageId'))
  if (!message) return ctx.body(null, 404)
  const format = ctx.req.query('format') ?? 'opus'
  if (format !== 'opus' && format !== 'wav') return ctx.body(null, 400)
  if (!speech) return ctx.body(null, 503)
  const mime = format === 'wav' ? 'audio/wav' : 'audio/ogg; codecs=opus'
  if (ctx.req.raw.method === 'HEAD') return ctx.body(null, 200, { 'content-type': mime })
  if (!fixture.rateLimiter.take('demo-speech').ok) return ctx.body(null, 429)
  try {
    const text = fixture.redactor.forReservation(fixture.reservationId)(message.text)
    const audio = await streamGradiumReply(speech, { logger }, {
      text, language: view.language, format, signal: AbortSignal.any([ctx.req.raw.signal, view.signal]),
    })
    return ctx.body(audio, 200, { 'content-type': mime, 'accept-ranges': 'none' })
  } catch { return ctx.body(null, view.signal.aborted ? 409 : 502) }
})
const callOptions = { audioTransport: 'direct' as const, staffCookie: 'arbio_staff', speech, logger }
app.route('/', createVoiceCallRoutes(fixture, fixture.redactor, callOptions))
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
