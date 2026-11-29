import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAdaptorServer } from '@hono/node-server'
import { Hono, type Context } from 'hono'
import { getCookie, setCookie } from 'hono/cookie'
import { build } from 'vite'
import { z } from 'zod'
import type { Clock } from '../src/core/contracts/ids'
import { createStaffVoiceNavDemoFixture } from '../src/server/staff-voice-nav/demo-fixture'
import { createGeminiStaffVoiceNavigator, DEFAULT_DECISION_MODEL } from '../src/server/staff-voice-nav/decisions-client'
import { rankInbox } from '../src/server/staff-voice-nav/ranking'
import { createMockStaffVoiceNavigator } from '../src/server/staff-voice-nav/mock-navigator'
import { createStaffVoiceNavController } from '../src/server/staff-voice-nav/controller'
import { createStaffVoiceNavRoutes } from '../src/server/staff-voice-nav/routes'
import type { TeamFilter } from '../src/server/staff-voice-nav/types'

export const DEMO_HOSTNAME = '127.0.0.1'
export const DEFAULT_DEMO_PORT = 8799
export const DEMO_STAFF_COOKIE = 'arbio_staff'
export const DEFAULT_BOOTSTRAP_TTL_MS = 15 * 60_000

const TEAM_FILTERS = [
  'all',
  'maintenance',
  'cleaning',
  'local_ops',
  'guest_comms',
  'guest_experience',
  'central_ops',
  'finance',
] as const
const TeamFilterSchema = z.enum(TEAM_FILTERS)

export const DEMO_CSP = [
  "default-src 'self'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "form-action 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
].join('; ')

export const DEMO_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'private, no-store',
  'Content-Security-Policy': DEMO_CSP,
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': [
    'camera=()',
    'microphone=(self)',
    'geolocation=()',
    'payment=()',
    'usb=()',
    'display-capture=()',
    'accelerometer=()',
    'gyroscope=()',
    'magnetometer=()',
    'midi=()',
  ].join(', '),
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
}

const sha256 = (value: string) => createHash('sha256').update(value).digest()
const equalsSecret = (supplied: string, expectedDigest: Buffer): boolean =>
  supplied.length > 0 && timingSafeEqual(sha256(supplied), expectedDigest)

export interface DemoAsset {
  path: string
  bytes: string | Uint8Array
  mime: string
}

export interface StaffVoiceNavDemoAppOptions {
  host: string
  origin: string
  assets: readonly DemoAsset[]
  language?: 'de' | 'en'
  passcode?: string
  passcodeFromEnv?: boolean
  geminiKey?: string
  decisionModel?: string
  gradiumKey?: string
  gradiumVoiceId?: string
  localWhisper?: { modelPath: string; executable?: string }
  bootstrap?: string
  bootstrapTtlMs?: number
  clock?: Clock
}

export interface StartupBannerOptions {
  decisionMode: string
  localSttAvailable: boolean
  origin: string
  bootstrap: string
  passcode?: string
  passcodeFromEnv: boolean
}

export function createVirtualEntrySource(): string {
  return `
          import { createElement } from 'react'
          import { createRoot } from 'react-dom/client'
          import { DemoInboxApp } from '/web/src/staff-voice-nav/DemoInboxApp.tsx'

          const mountEl = document.querySelector('#app')
          const fragment = new URLSearchParams(location.hash.slice(1))

          async function start() {
            if (fragment.has('join')) {
              const join = fragment.get('join') ?? ''
              history.replaceState(null, '', '/staff')
              const res = await fetch('/demo/session', {
                method: 'POST',
                headers: { Authorization: 'Bearer ' + join },
                credentials: 'same-origin',
                cache: 'no-store',
              })
              if (!res.ok) {
                throw new Error('This sign-in link expired or is already bound to another browser. Restart the demo for a fresh link.')
              }
            }
            createRoot(mountEl).render(
              createElement(DemoInboxApp, {
                language: mountEl.lang || 'en',
                localSttAvailable: mountEl.dataset.localStt === '1',
                decisionMode: mountEl.dataset.mode || '',
              }),
            )
          }

          start().catch((err) => {
            mountEl.textContent = err.message
          })
        `
}

export async function buildDemoAssets(root = fileURLToPath(new URL('../', import.meta.url))): Promise<DemoAsset[]> {
  const entry = 'virtual:arbio-staff-voice-nav-demo'
  const compiled = await build({
    root,
    configFile: false,
    envFile: false,
    publicDir: false,
    logLevel: 'error',
    oxc: { jsx: { runtime: 'automatic' } },
    plugins: [
      {
        name: 'staff-voice-nav-demo-entry',
        resolveId(id) {
          if (id === entry) return '\0' + entry
        },
        load(id) {
          if (id !== '\0' + entry) return
          return createVirtualEntrySource()
        },
      },
    ],
    build: {
      write: false,
      assetsInlineLimit: 0,
      modulePreload: false,
      sourcemap: false,
      rolldownOptions: { input: entry, output: { entryFileNames: 'assets/staff-nav-demo.js' } },
    },
  })

  const bundles = Array.isArray(compiled) ? compiled : [compiled]
  const assets: DemoAsset[] = []
  for (const bundle of bundles) {
    if (!('output' in bundle)) throw new Error('Unexpected Vite watch output')
    for (const item of bundle.output) {
      const assetPath = '/' + item.fileName
      const bytes = item.type === 'chunk' ? item.code : item.source
      const mime = assetPath.endsWith('.css')
        ? 'text/css'
        : assetPath.endsWith('.js')
          ? 'text/javascript'
          : 'application/octet-stream'
      assets.push({
        path: assetPath,
        bytes: typeof bytes === 'string' ? bytes : Uint8Array.from(bytes),
        mime,
      })
    }
  }
  return assets
}

export function formatStartupBanner(options: StartupBannerOptions): string {
  const passcodeLine =
    options.passcodeFromEnv || !options.passcode
      ? '2FA Code   (using STAFF_NAV_DEMO_CODE from environment)  (for Penthouse 6A €240 approval)'
      : `2FA Code   ${options.passcode}  (for Penthouse 6A €240 approval)`
  return [
    'Arbio · Staff Voice Navigator Demo (Decisions API)',
    `Mode       ${options.decisionMode}`,
    `Speech     ${options.localSttAvailable ? 'local whisper.cpp' : 'typed commands'}`,
    `Staff URL  ${options.origin}/staff#join=${options.bootstrap}`,
    passcodeLine,
    'The Staff URL can be used once and expires in 15 minutes.',
  ].join('\n')
}

const escapeAttr = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

export function createStaffVoiceNavDemoApp(options: StaffVoiceNavDemoAppOptions) {
  let host = options.host
  let origin = options.origin
  const language = options.language === 'de' ? 'de' : 'en'
  const clock: Clock = options.clock ?? { now: () => new Date() }
  const passcodeFromEnv = Boolean(options.passcodeFromEnv)
  const passcode = options.passcode?.trim() || String(randomInt(1_000_000)).padStart(6, '0')
  const geminiKey = options.geminiKey?.trim()
  const decisionModel = options.decisionModel?.trim() || DEFAULT_DECISION_MODEL
  const gradiumKey = options.gradiumKey?.trim()
  const localSttAvailable = Boolean(options.localWhisper)
  const decisionMode = geminiKey ? `${decisionModel} (live Decisions API)` : 'mock-decision-navigator (offline demo)'

  const fixture = createStaffVoiceNavDemoFixture({ clock, language, secondFactorPasscode: passcode })
  const logger = { info() {}, warn() {}, error() {} }
  const speech = gradiumKey
    ? { apiKey: gradiumKey, voiceId: options.gradiumVoiceId?.trim() || undefined }
    : undefined

  const app = new Hono()
  const styles: string[] = []
  for (const asset of options.assets) {
    if (asset.path.endsWith('.css')) styles.push(asset.path)
    app.get(asset.path, (ctx) =>
      ctx.body(typeof asset.bytes === 'string' ? asset.bytes : Uint8Array.from(asset.bytes), 200, {
        'Content-Type': asset.mime,
      }),
    )
  }

  const headers = new Hono()
  headers.use('*', async (ctx, next) => {
    for (const [name, value] of Object.entries(DEMO_SECURITY_HEADERS)) {
      ctx.header(name, value)
    }
    if (ctx.req.header('host') !== host) return ctx.body(null, 403)
    if (ctx.req.header('sec-fetch-site') === 'cross-site' && ctx.req.method !== 'GET') return ctx.body(null, 403)
    await next()
    try {
      for (const [name, value] of Object.entries(DEMO_SECURITY_HEADERS)) {
        ctx.res.headers.set(name, value)
      }
    } catch {
      const nextHeaders = new Headers(ctx.res.headers)
      for (const [name, value] of Object.entries(DEMO_SECURITY_HEADERS)) {
        nextHeaders.set(name, value)
      }
      ctx.res = new Response(ctx.res.body, {
        status: ctx.res.status,
        statusText: ctx.res.statusText,
        headers: nextHeaders,
      })
    }
  })

  const pageHtml = `<!doctype html>
<html lang="${language}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Arbio · Staff Voice Navigator Demo</title>
  ${styles.map((href) => `<link rel="stylesheet" href="${href}">`).join('')}
</head>
<body>
  <div id="app" lang="${language}" data-local-stt="${localSttAvailable ? '1' : '0'}" data-mode="${escapeAttr(decisionMode)}"></div>
  <script type="module" src="/assets/staff-nav-demo.js"></script>
</body>
</html>`

  app.get('/', (ctx) => ctx.redirect('/staff'))
  app.get('/staff', (ctx) => ctx.html(pageHtml))

  const bootstrap = options.bootstrap ?? randomBytes(32).toString('base64url')
  const bootstrapDigest = sha256(bootstrap)
  const deadline = clock.now().getTime() + (options.bootstrapTtlMs ?? DEFAULT_BOOTSTRAP_TTL_MS)
  let bootstrapUsed = false

  app.post('/demo/session', (ctx) => {
    const budget = fixture.rateLimiter.take('demo-session')
    if (!budget.ok) {
      if (budget.retryAfterSeconds) ctx.header('Retry-After', String(budget.retryAfterSeconds))
      return ctx.body(null, 429)
    }
    const nowMs = clock.now().getTime()
    const auth = ctx.req.header('authorization') ?? ''
    const credential = auth.startsWith('Bearer ') ? auth.slice(7) : ''
    const secFetchSite = ctx.req.header('sec-fetch-site')
    if (
      ctx.req.header('origin') !== origin ||
      secFetchSite === 'cross-site' ||
      secFetchSite === 'same-site' ||
      bootstrapUsed || nowMs >= deadline ||
      !equalsSecret(credential, bootstrapDigest)
    ) {
      return ctx.body(null, 403)
    }

    bootstrapUsed = true
    setCookie(ctx, DEMO_STAFF_COOKIE, fixture.staffSession, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/api/staff/voice-nav',
      maxAge: 4 * 3600,
    })
    return ctx.body(null, 204)
  })

  app.all('/demo/session', (ctx) => {
    ctx.header('Allow', 'POST')
    return ctx.body(null, 405)
  })

  const guardDemoApi = (ctx: Context): { staffId: string } | Response => {
    const secFetchSite = ctx.req.header('sec-fetch-site')
    const reqOrigin = ctx.req.header('origin')
    if (
      secFetchSite === 'cross-site' ||
      secFetchSite === 'same-site' ||
      (reqOrigin !== undefined && reqOrigin !== origin) ||
      (ctx.req.method !== 'GET' && reqOrigin !== origin)
    ) {
      return ctx.body(null, 403)
    }
    const session = fixture.tokens.verifyStaffSession(getCookie(ctx, DEMO_STAFF_COOKIE) ?? '')
    if (!session) return ctx.body(null, 401)
    if (ctx.req.method !== 'GET' && ctx.req.header('x-requested-with') !== 'backoffice') {
      return ctx.body(null, 403)
    }
    return session
  }

  app.get('/api/staff/voice-nav/demo-state', (ctx) => {
    const auth = guardDemoApi(ctx)
    if (auth instanceof Response) return auth
    const budget = fixture.rateLimiter.take('demo-state:' + auth.staffId)
    if (!budget.ok) {
      if (budget.retryAfterSeconds) ctx.header('Retry-After', String(budget.retryAfterSeconds))
      return ctx.body(null, 429)
    }
    const rawTeam = ctx.req.query('team')
    let team: TeamFilter = 'all'
    if (rawTeam !== undefined) {
      const parsed = TeamFilterSchema.safeParse(rawTeam)
      if (!parsed.success) return ctx.body(null, 400)
      team = parsed.data
    }
    const snap = fixture.snapshot()
    const ranked = rankInbox(snap.inbox, { teamFilter: team })
    return ctx.json({ ranked, snapshot: snap })
  })

  app.all('/api/staff/voice-nav/demo-state', (ctx) => {
    const auth = guardDemoApi(ctx)
    if (auth instanceof Response) return auth
    ctx.header('Allow', 'GET')
    return ctx.body(null, 405)
  })

  app.post('/api/staff/voice-nav/demo-reset', (ctx) => {
    const auth = guardDemoApi(ctx)
    if (auth instanceof Response) return auth
    const budget = fixture.rateLimiter.take('demo-reset:' + auth.staffId)
    if (!budget.ok) {
      if (budget.retryAfterSeconds) ctx.header('Retry-After', String(budget.retryAfterSeconds))
      return ctx.body(null, 429)
    }
    fixture.reset()
    controller.clearPending()
    return ctx.body(null, 204)
  })

  app.all('/api/staff/voice-nav/demo-reset', (ctx) => {
    const auth = guardDemoApi(ctx)
    if (auth instanceof Response) return auth
    ctx.header('Allow', 'POST')
    return ctx.body(null, 405)
  })

  const navigator = geminiKey
    ? createGeminiStaffVoiceNavigator({ apiKey: geminiKey, model: decisionModel, clock, logger })
    : createMockStaffVoiceNavigator()
  const controller = createStaffVoiceNavController({
    ...fixture,
    visibility: fixture.core.visibility,
    navigator,
    logger,
  })
  app.route('/', createStaffVoiceNavRoutes({
    ...fixture, logger,
    config: { gradium: speech, localWhisper: options.localWhisper },
  }, fixture.redactor, {
    staffCookie: DEMO_STAFF_COOKIE,
    controller,
    verifySecondFactor: fixture.tokens.checkStaffPasscode,
    speech,
  }))

  headers.route('/', app)

  return {
    app: headers,
    fixture,
    bootstrap,
    passcode: passcodeFromEnv ? undefined : passcode,
    passcodeFromEnv,
    decisionMode,
    localSttAvailable,
    setAddress(nextHost: string, nextOrigin: string) {
      host = nextHost
      origin = nextOrigin
    },
  }
}

export interface StartDemoServerOptions {
  env?: NodeJS.ProcessEnv
  assets?: readonly DemoAsset[]
  clock?: Clock
  log?: (message: string) => void
  errorLog?: (message: string) => void
  onErrorExit?: () => void
}

export async function createStaffVoiceNavDemoFromEnv(options: StartDemoServerOptions = {}) {
  const env = options.env ?? process.env
  const requestedPort = Number(env.STAFF_NAV_DEMO_PORT ?? DEFAULT_DEMO_PORT)
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error('Invalid STAFF_NAV_DEMO_PORT')
  }
  if (env.STAFF_NAV_DEMO_PORT !== undefined && requestedPort < 1) {
    throw new Error('Invalid STAFF_NAV_DEMO_PORT')
  }

  const initialHost = `${DEMO_HOSTNAME}:${requestedPort}`
  const initialOrigin = `http://${initialHost}`
  const envPasscode = env.STAFF_NAV_DEMO_CODE?.trim()
  const passcodeFromEnv = Boolean(envPasscode)
  const passcode = envPasscode || String(randomInt(1_000_000)).padStart(6, '0')
  const assets = options.assets ?? (await buildDemoAssets())

  const demo = createStaffVoiceNavDemoApp({
    host: initialHost,
    origin: initialOrigin,
    assets,
    language: env.STAFF_NAV_DEMO_LANGUAGE === 'de' ? 'de' : 'en',
    passcode,
    passcodeFromEnv,
    geminiKey: env.GEMINI_API_KEY?.trim(),
    decisionModel: env.GEMINI_MODEL_DECISION?.trim() || DEFAULT_DECISION_MODEL,
    gradiumKey: env.GRADIUM_API_KEY?.trim(),
    gradiumVoiceId: env.GRADIUM_VOICE_ID?.trim() || undefined,
    localWhisper: env.LOCAL_WHISPER_MODEL?.trim()
      ? { modelPath: env.LOCAL_WHISPER_MODEL.trim(), executable: env.LOCAL_WHISPER_BIN?.trim() } : undefined,
    clock: options.clock,
  })

  return { demo, requestedPort, allowPortFallback: env.STAFF_NAV_DEMO_PORT === undefined }
}

export async function startStaffVoiceNavDemoServer(options: StartDemoServerOptions = {}) {
  const { demo, requestedPort, allowPortFallback } = await createStaffVoiceNavDemoFromEnv(options)
  const log = options.log ?? ((msg: string) => console.log(msg))
  const errorLog = options.errorLog ?? ((msg: string) => console.error(msg))
  const server = createAdaptorServer({ fetch: demo.app.fetch })

  return await new Promise<{
    server: ReturnType<typeof createAdaptorServer>
    host: string
    origin: string
    bootstrap: string
    passcode: string | undefined
    passcodeFromEnv: boolean
    fixture: typeof demo.fixture
    app: typeof demo.app
    close: () => Promise<void>
  }>((resolveStart, rejectStart) => {
    let settled = false
    let retried = false

    server.on('listening', () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        const err = new Error('Unexpected server address')
        if (!settled) {
          settled = true
          rejectStart(err)
        }
        return
      }
      const boundHost = `${DEMO_HOSTNAME}:${addr.port}`
      const boundOrigin = `http://${boundHost}`
      demo.setAddress(boundHost, boundOrigin)
      log(
        formatStartupBanner({
          decisionMode: demo.decisionMode,
          localSttAvailable: demo.localSttAvailable,
          origin: boundOrigin,
          bootstrap: demo.bootstrap,
          passcode: demo.passcode,
          passcodeFromEnv: demo.passcodeFromEnv,
        }),
      )
      if (!settled) {
        settled = true
        resolveStart({
          server,
          host: boundHost,
          origin: boundOrigin,
          bootstrap: demo.bootstrap,
          passcode: demo.passcode,
          passcodeFromEnv: demo.passcodeFromEnv,
          fixture: demo.fixture,
          app: demo.app,
          close: () =>
            new Promise<void>((res, rej) => {
              server.close((err) => (err ? rej(err) : res()))
            }),
        })
      }
    })

    server.on('error', (err) => {
      if ('code' in err && err.code === 'EADDRINUSE' && allowPortFallback && !retried) {
        retried = true
        server.listen(0, DEMO_HOSTNAME)
        return
      }
      errorLog('Could not start Staff Voice Navigator demo server.')
      options.onErrorExit?.()
      if (!settled) {
        settled = true
        rejectStart(err)
      }
    })

    server.listen(requestedPort, DEMO_HOSTNAME)
  })
}

function isDirectExecution(): boolean {
  const entryArg = process.argv[1]
  if (!entryArg) return false
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(entryArg))
  } catch {
    return false
  }
}

if (isDirectExecution()) {
  let loggedError = false
  void startStaffVoiceNavDemoServer({
    onErrorExit: () => {
      loggedError = true
      process.exitCode = 1
    },
  }).catch((err) => {
    if (!loggedError) {
      console.error(err instanceof Error ? err.message : 'Could not start Staff Voice Navigator demo server.')
    }
    process.exitCode = 1
  })
}
