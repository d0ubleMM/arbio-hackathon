import { Hono } from 'hono'
import { registerTicketDesk } from '../ticketing/desk'
import type { Context, MiddlewareHandler } from 'hono'
import type { HttpApp, HttpDeps } from '@core/contracts'
import { createRateLimiter } from '@server/security'
import type { AppEnv, AppOptions, RouteContext } from './types'
import { clientAddress } from './client-address'
import { registerDevRoutes } from './dev'
import { registerDictation } from './dictation'
import { practiceRoutes } from '../practice/routes'
import { COST, limit, own, staffGrant } from './guards'
import { registerCrewRoutes } from '../crew/routes'
import { registerGuestRoutes } from './guest'
import { responseHeaders } from './headers'
import { fail, rateLimited } from './respond'
import { registerPilotProxy } from './pilot-proxy'
import { on } from './route'
import { ids, parseId } from './schemas'
import { registerStaffRoutes } from './staff'
import { DEFAULT_WEB_DIST, isApiPath, registerWebClient } from './static'

const DEFAULT_PING_MS = 20_000
/**
 * The login's own bucket (see LOGIN_COST in guards.ts): six attempts at once per address, then one every ten
 * seconds. It runs on real time like sessions do, so a jump of the replayer's clock neither refills nor drains it.
 */
export const LOGIN_RATE = { capacity: 12, refillPerSecond: 0.2 }
const realTime = { now: (): Date => new Date() }

/** Sets the headers a response does not carry yet. Responses from mounted apps may have frozen headers. */
function withHeaders(c: Context<AppEnv>, headers: Record<string, string>): void {
  const missing = Object.entries(headers).filter(([name]) => !c.res.headers.has(name))
  if (missing.length === 0) return
  try {
    for (const [name, value] of missing) c.res.headers.set(name, value)
  } catch {
    const copy = new Response(c.res.body, c.res)
    for (const [name, value] of missing) copy.headers.set(name, value)
    c.res = copy
  }
}

/** Request log: method, route name, status and duration. Never paths with tokens, bodies or addresses. */
function requestLog(deps: HttpDeps, headers: Record<string, string>): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const started = performance.now()
    c.set('route', 'unmatched')
    c.set('clientAddress', clientAddress(c.env, c.req.raw.headers))
    await next()
    withHeaders(c, isApiPath(c.req.path) ? { ...headers, 'Cache-Control': 'no-store' } : headers)
    deps.logger.info('http.request', {
      method: c.req.method,
      route: c.get('route'),
      status: c.res.status,
      ms: Math.round(performance.now() - started),
    })
  }
}

/** Per-address budget for every API request, and no state-changing request from another site. */
function apiGuard(deps: HttpDeps): MiddlewareHandler<AppEnv> {
  // A live microphone exchanges ten small packets per second. Charge only this exact transport
  // against its own bounded budget; ordinary case traffic shares its existing address bucket.
  const voiceTraffic = createRateLimiter({capacity:240, refillPerSecond:120, clock:realTime})
  // Case IDs may include a colon, which the browser API client encodes in a path segment.
  const caseSegment = '[A-Za-z0-9](?:[\\w.:-]|%3[aA]){0,127}'
  const guestAudio = new RegExp('^/api/g/[\\w-]{43}/cases/' + caseSegment + '/call/audio$')
  const phoneAudio = /^\/api\/phone\/web\/[0-9a-f-]{36}\.[\w-]{43}\/call\/audio$/
  const bridgeAudio = new RegExp('^/api/staff/cases/' + caseSegment + '/phone/agent/[0-9a-f-]{36}/guest/audio$')
  const staffAudio = new RegExp('^/api/staff/cases/' + caseSegment + '(?:/phone/browser)?/call/audio$')
  return async (c, next) => {
    if (!isApiPath(c.req.path)) return next()
    const changing = c.req.method !== 'GET' && c.req.method !== 'HEAD'
    if (changing && c.req.path.startsWith('/api/') && c.req.header('sec-fetch-site') === 'cross-site') return fail(c, 'forbidden')
    if (c.req.method === 'POST' && c.req.header('content-type')?.toLowerCase() === 'audio/l16;rate=24000;channels=1' &&
      (guestAudio.test(c.req.path) || phoneAudio.test(c.req.path) || staffAudio.test(c.req.path) || bridgeAudio.test(c.req.path))) {
      const packet = voiceTraffic.take(c.get('clientAddress'))
      return packet.ok ? next() : rateLimited(c,packet.retryAfterSeconds)
    }
    const limited = limit(c, deps, `addr:${c.get('clientAddress')}`, COST.read)
    if (limited !== undefined) return limited
    return next()
  }
}

/**
 * Behind a TLS-terminating tunnel a request arrives as http:// (the Node adapter takes the scheme from the
 * socket). Mounted apps compare the Origin header with the request's own origin, so a request that comes from
 * the public site is handed on with the public origin. Requests from any other origin stay as they are.
 */
export function asPublicRequest(request: Request, publicOrigin: string): Request {
  if (request.headers.get('origin') !== publicOrigin) return request
  const url = new URL(request.url)
  if (url.origin === publicOrigin) return request
  return new Request(new URL(`${url.pathname}${url.search}`, publicOrigin), request)
}

function originOf(publicBaseUrl: string): string | undefined {
  try {
    return new URL(publicBaseUrl).origin
  } catch {
    return undefined
  }
}

/** Each mount receives the request for its path and everything below it. Paths may contain :params. */
function registerMounts(app: Hono<AppEnv>, mounts: NonNullable<HttpDeps['mount']>, publicBaseUrl: string): void {
  const publicOrigin = originOf(publicBaseUrl)
  for (const mount of mounts) {
    const base = mount.path.replace(/\/+$/, '')
    const forward = (c: Context<AppEnv>) => {
      c.set('route', 'mount')
      // A path parameter named like a member of Object.prototype ("constructor", "toString") is never an id. A
      // mounted app that looks ids up in a plain object would find the inherited member and fail on it.
      if (Object.values(c.req.param()).some((value) => value in Object.prototype)) return fail(c, 'not_found')
      return mount.app.fetch(publicOrigin === undefined ? c.req.raw : asPublicRequest(c.req.raw, publicOrigin))
    }
    if (base === '') {
      app.all('/*', forward)
    } else {
      app.all(base, forward)
      app.all(`${base}/*`, forward)
    }
  }
}

/**
 * The HTTP layer: every route of ROUTES (src/core/contracts/http.ts). Routes check access, validate input,
 * hand events to the engine and answer with the audience view. They never build state themselves.
 */
export function createApp(deps: HttpDeps, options: AppOptions = {}): HttpApp & Hono<AppEnv> {
  const app = new Hono<AppEnv>()
  const ctx: RouteContext = {
    deps,
    options: { pingMs: options.pingMs ?? DEFAULT_PING_MS },
    loginLimiter: options.loginLimiter ?? createRateLimiter({ ...LOGIN_RATE, clock: realTime }),
  }
  const headers = responseHeaders(deps.config.publicBaseUrl, options.csp)

  app.use('*', requestLog(deps, headers))
  app.use('*', apiGuard(deps))

  on(app, 'health', (c) => c.json({ ok: true }))
  registerPilotProxy(app, { publicBaseUrl: deps.config.publicBaseUrl })
  registerGuestRoutes(app, ctx)
  registerStaffRoutes(app, ctx)
  registerTicketDesk(app,deps)
  app.use('/api/staff/practice/*',async(c,next) => {
    const grant = staffGrant(c,deps,{mutating:true})
    return grant.ok ? next() : grant.response
  })
  app.route('/api/staff/practice',practiceRoutes(() => true))
  registerCrewRoutes(app, ctx, options.repairVisual, options.crewJobLink)
  if (deps.config.demoMode && deps.demo !== undefined) registerDevRoutes(app, ctx, deps.demo)
  registerDictation(app, deps)
  registerMounts(app, deps.mount ?? [], deps.config.publicBaseUrl)
  // A mounted phone adapter takes precedence. The standard desk call still runs without it.
  app.get('/api/staff/cases/:caseId/phone', c => {
    const grant = staffGrant(c, deps, { mutating: false })
    if (!grant.ok) return grant.response
    const caseId = parseId(ids.case, c.req.param('caseId'))
    if (!own(deps.engine.world().cases, caseId)) return fail(c, 'not_found')
    return c.json({ configured: false })
  })
  app.use('/staff/case/:id/whatsapp-call', async (c, next) => {
    const auth = staffGrant(c, deps, { mutating: false })
    if (!auth.ok) return auth.response
    await next()
    if (c.res.ok && c.res.headers.get('content-type')?.includes('text/html')) {
      c.res.headers.set('Permissions-Policy', headers['Permissions-Policy']!.replace('display-capture=()', 'display-capture=(self)'))
      c.res.headers.set('Cache-Control', 'private, no-store')
    }
  })
  registerWebClient(app, options.webDistDir ?? DEFAULT_WEB_DIST)

  app.notFound((c) => fail(c, 'not_found'))
  app.onError((error, c) => {
    deps.logger.error('http.error', { route: c.get('route'), error: error.name })
    return fail(c, 'internal')
  })
  return app
}
