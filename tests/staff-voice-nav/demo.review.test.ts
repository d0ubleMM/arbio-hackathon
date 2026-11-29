import { describe, expect, test, vi } from 'vitest'
import {
  createStaffVoiceNavDemoApp,
  createVirtualEntrySource,
  DEMO_STAFF_COOKIE,
  formatStartupBanner,
  createStaffVoiceNavDemoFromEnv,
  type DemoAsset,
} from '../../scripts/staff-voice-nav-demo'

const STUB_ASSETS: DemoAsset[] = [
  { path: '/assets/staff-nav-demo.js', bytes: 'export {}', mime: 'text/javascript' },
  { path: '/assets/staff-nav-demo.css', bytes: 'body{}', mime: 'text/css' },
]

function parseCookies(res: Response): Map<string, { pair: string; value: string; raw: string }> {
  const map = new Map<string, { pair: string; value: string; raw: string }>()
  const headerList =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : []
  for (const raw of headerList) {
    const pair = raw.split(';')[0]?.trim() ?? ''
    const eq = pair.indexOf('=')
    if (eq > 0) {
      map.set(pair.slice(0, eq), { pair, value: pair.slice(eq + 1), raw })
    }
  }
  return map
}

function runVirtualEntry(options: {
  hash: string
  fetchImpl: (...args: unknown[]) => Promise<unknown>
}) {
  const source = createVirtualEntrySource()
  const bodyWithoutImports = source.replace(/^\s*import\s+.*$/gm, '')
  const replaceState = vi.fn()
  const render = vi.fn()
  const mountEl = { lang: 'en', dataset: {}, textContent: '' }

  const AsyncFn = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...vals: unknown[]) => Promise<void>
  const runner = new AsyncFn(
    'document',
    'location',
    'history',
    'fetch',
    'createRoot',
    'createElement',
    'DemoInboxApp',
    bodyWithoutImports,
  )

  return {
    replaceState,
    render,
    mountEl,
    run: async () => {
      await runner(
        { querySelector: () => mountEl },
        { hash: options.hash },
        { replaceState },
        options.fetchImpl,
        () => ({ render }),
        (comp: unknown, props: unknown) => ({ comp, props }),
        () => null,
      )
      await new Promise((r) => setTimeout(r, 20))
    },
  }
}

describe('Finding 8: #join bootstrap link is single-use, expires in 15 min, and clears location.hash before fetch', () => {
  test('the first redemption signs in the browser and all later redemptions fail', async () => {
    const host = '127.0.0.1:18799'
    const origin = `http://${host}`
    const demo = createStaffVoiceNavDemoApp({
      host,
      origin,
      assets: STUB_ASSETS,
      passcode: 'stub-demo-passcode',
    })

    // 1. First browser redeems #join
    const first = await demo.app.request(`${origin}/demo/session`, {
      method: 'POST',
      headers: {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${demo.bootstrap}`,
      },
    })
    expect(first.status).toBe(204)
    const firstCookies = parseCookies(first)
    expect(firstCookies.has(DEMO_STAFF_COOKIE)).toBe(true)

    const staffCookie = firstCookies.get(DEMO_STAFF_COOKIE)!
    expect(staffCookie.raw).toMatch(/HttpOnly/i)
    expect(staffCookie.raw).toMatch(/SameSite=Strict/i)
    for (const cookie of [staffCookie.pair, '']) {
      const replay = await demo.app.request(`${origin}/demo/session`, {
        method: 'POST',
        headers: { Host: host, Origin: origin, Authorization: `Bearer ${demo.bootstrap}`, Cookie: cookie },
      })
      expect(replay.status).toBe(403)
      expect(replay.headers.has('set-cookie')).toBe(false)
    }
  })

  test('#join link expires after 15 minutes both unclaimed and for the bound browser', async () => {
    let nowMs = Date.parse('2026-11-28T12:00:00.000Z')
    const clock = { now: () => new Date(nowMs) }
    const host = '127.0.0.1:18799'
    const origin = `http://${host}`

    // Case A: unclaimed link expires at 15 minutes
    const unclaimed = createStaffVoiceNavDemoApp({
      host,
      origin,
      assets: STUB_ASSETS,
      clock,
    })
    nowMs += 15 * 60_000
    const afterDeadlineUnclaimed = await unclaimed.app.request(`${origin}/demo/session`, {
      method: 'POST',
      headers: {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${unclaimed.bootstrap}`,
      },
    })
    expect(afterDeadlineUnclaimed.status).toBe(403)

    // Case B: bound browser link also expires at 15 minutes
    const bound = createStaffVoiceNavDemoApp({
      host,
      origin,
      assets: STUB_ASSETS,
      clock,
    })
    const initial = await bound.app.request(`${origin}/demo/session`, {
      method: 'POST',
      headers: {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${bound.bootstrap}`,
      },
    })
    expect(initial.status).toBe(204)
    const staffCookie = parseCookies(initial).get(DEMO_STAFF_COOKIE)!

    nowMs += 15 * 60_000
    const afterDeadlineBound = await bound.app.request(`${origin}/demo/session`, {
      method: 'POST',
      headers: {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${bound.bootstrap}`,
        Cookie: staffCookie.pair,
      },
    })
    expect(afterDeadlineBound.status).toBe(403)
    expect(afterDeadlineBound.headers.has('set-cookie')).toBe(false)
  })

  test('startup banner describes a one-time link with a 15-minute expiry', () => {
    const banner = formatStartupBanner({
      decisionMode: 'mock-decision-navigator (offline demo)',
      localSttAvailable: false,
      origin: 'http://127.0.0.1:8799',
      bootstrap: 'demo-bootstrap-token',
      passcode: 'abc123',
      passcodeFromEnv: false,
    })
    expect(banner).toContain('15 minutes')
    expect(banner).toMatch(/used once/i)
  })

  test('browser bootstrap clears #join via history.replaceState before fetch, even when fetch throws', async () => {
    const callOrder: string[] = []
    const rejectingFetch = vi.fn(async () => {
      callOrder.push('fetch')
      throw new Error('simulated network failure')
    })

    const harness = runVirtualEntry({
      hash: '#join=stub-bootstrap-token',
      fetchImpl: rejectingFetch,
    })
    harness.replaceState.mockImplementation(() => {
      callOrder.push('replaceState')
    })

    await harness.run()

    expect(harness.replaceState).toHaveBeenCalledWith(null, '', '/staff')
    expect(callOrder).toEqual(['replaceState', 'fetch'])
    expect(harness.mountEl.textContent).toBe('simulated network failure')
  })

  test('browser bootstrap still sends the captured #join Bearer token after clearing location.hash', async () => {
    const okFetch = vi.fn(async () => ({ ok: true, status: 204 }))
    const harness = runVirtualEntry({
      hash: '#join=captured-secret-token',
      fetchImpl: okFetch,
    })

    await harness.run()

    expect(harness.replaceState).toHaveBeenCalledWith(null, '', '/staff')
    expect(okFetch).toHaveBeenCalledWith('/demo/session', {
      method: 'POST',
      headers: { Authorization: 'Bearer captured-secret-token' },
      credentials: 'same-origin',
      cache: 'no-store',
    })
    expect(harness.render).toHaveBeenCalledTimes(1)
  })
})

describe('Finding 9: asset security headers, tightened CSP, cookie path scoping, and /demo-state & /demo-reset guards', () => {
  async function createAuthenticatedDemo() {
    const host = '127.0.0.1:18800'
    const origin = `http://${host}`
    const demo = createStaffVoiceNavDemoApp({
      host,
      origin,
      assets: STUB_ASSETS,
      passcode: 'stub-demo-passcode',
    })
    const sessionRes = await demo.app.request(`${origin}/demo/session`, {
      method: 'POST',
      headers: {
        Host: host,
        Origin: origin,
        Authorization: `Bearer ${demo.bootstrap}`,
      },
    })
    expect(sessionRes.status).toBe(204)
    const cookies = parseCookies(sessionRes)
    const staffCookie = cookies.get(DEMO_STAFF_COOKIE)!
    expect(staffCookie).toBeDefined()
    return { host, origin, demo, staffCookie }
  }

  test('bundled JS and CSS asset responses retain all security headers', async () => {
    const { host, origin, demo } = await createAuthenticatedDemo()

    for (const [assetPath, expectedMime] of [
      ['/assets/staff-nav-demo.js', 'text/javascript'],
      ['/assets/staff-nav-demo.css', 'text/css'],
    ] as const) {
      const res = await demo.app.request(`${origin}${assetPath}`, {
        headers: { Host: host },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get('content-type')).toContain(expectedMime)
      expect(res.headers.get('content-security-policy')).toBeTruthy()
      expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      expect(res.headers.get('referrer-policy')).toBe('no-referrer')
      expect(res.headers.get('permissions-policy')).toBeTruthy()
      expect(res.headers.get('x-frame-options')).toBe('DENY')
      expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin')
      expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin')
      expect(res.headers.get('cache-control')).toBe('private, no-store')
    }
  })

  test('GET /staff CSP disallows unsafe-inline and sets style-src self, form-action self, object-src none, and frame-src none', async () => {
    const { host, origin, demo } = await createAuthenticatedDemo()

    const res = await demo.app.request(`${origin}/staff`, {
      headers: { Host: host },
    })
    expect(res.status).toBe(200)
    const csp = res.headers.get('content-security-policy') ?? ''
    expect(csp).not.toContain("'unsafe-inline'")
    expect(csp).toContain("style-src 'self'")
    expect(csp).toContain("form-action 'self'")
    expect(csp).toContain("object-src 'none'")
    expect(csp).toContain("frame-src 'none'")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).toContain("base-uri 'none'")
    expect(res.headers.get('x-frame-options')).toBe('DENY')
    expect(res.headers.get('cross-origin-opener-policy')).toBe('same-origin')
    expect(res.headers.get('cross-origin-resource-policy')).toBe('same-origin')

    // Redirect from / to /staff and 403 on wrong Host also carry security headers
    const redirectRes = await demo.app.request(`${origin}/`, {
      headers: { Host: host },
    })
    expect(redirectRes.status).toBe(302)
    expect(redirectRes.headers.get('location')).toBe('/staff')
    expect(redirectRes.headers.get('content-security-policy')).toContain("style-src 'self'")
    expect(redirectRes.headers.get('x-content-type-options')).toBe('nosniff')

    const wrongHost = await demo.app.request(`${origin}/staff`, {
      headers: { Host: 'evil.example:8799' },
    })
    expect(wrongHost.status).toBe(403)
    expect(wrongHost.headers.get('x-content-type-options')).toBe('nosniff')

    const wrongSessionMethod = await demo.app.request(`${origin}/demo/session`, {
      method: 'GET',
      headers: { Host: host },
    })
    expect(wrongSessionMethod.status).toBe(405)
    expect(wrongSessionMethod.headers.get('allow')).toBe('POST')
  })

  test('arbio_staff cookie is scoped to Path=/api/staff/voice-nav rather than /', async () => {
    const { staffCookie } = await createAuthenticatedDemo()
    expect(staffCookie.raw).toMatch(/HttpOnly/i)
    expect(staffCookie.raw).toMatch(/SameSite=Strict/i)
    expect(staffCookie.raw).toMatch(/Path=\/api\/staff\/voice-nav(?:;|$)/i)
  })

  test('GET /api/staff/voice-nav/demo-state enforces CORP, Origin/Sec-Fetch-Site, method, team validation, and rate limiting', async () => {
    const { host, origin, demo, staffCookie } = await createAuthenticatedDemo()

    // Valid GET without team param
    const okRes = await demo.app.request(`${origin}/api/staff/voice-nav/demo-state`, {
      headers: { Host: host, Cookie: staffCookie.pair },
    })
    expect(okRes.status).toBe(200)
    expect(okRes.headers.get('cross-origin-resource-policy')).toBe('same-origin')

    // Valid GET with valid team param
    const validTeam = await demo.app.request(`${origin}/api/staff/voice-nav/demo-state?team=finance`, {
      headers: { Host: host, Cookie: staffCookie.pair },
    })
    expect(validTeam.status).toBe(200)

    // Blocks Sec-Fetch-Site: cross-site on GET
    const crossSite = await demo.app.request(`${origin}/api/staff/voice-nav/demo-state`, {
      headers: { Host: host, Cookie: staffCookie.pair, 'Sec-Fetch-Site': 'cross-site' },
    })
    expect(crossSite.status).toBe(403)

    // Blocks Sec-Fetch-Site: same-site (other port on 127.0.0.1) on GET
    const sameSite = await demo.app.request(`${origin}/api/staff/voice-nav/demo-state`, {
      headers: { Host: host, Cookie: staffCookie.pair, 'Sec-Fetch-Site': 'same-site' },
    })
    expect(sameSite.status).toBe(403)

    // Blocks foreign Origin on GET
    const badOrigin = await demo.app.request(`${origin}/api/staff/voice-nav/demo-state`, {
      headers: { Host: host, Cookie: staffCookie.pair, Origin: 'http://127.0.0.1:3000' },
    })
    expect(badOrigin.status).toBe(403)

    // Rejects invalid team query param with 400
    const badTeam = await demo.app.request(`${origin}/api/staff/voice-nav/demo-state?team=invalid_team_value`, {
      headers: { Host: host, Cookie: staffCookie.pair },
    })
    expect(badTeam.status).toBe(400)

    // Rejects empty team query param with 400
    const emptyTeam = await demo.app.request(`${origin}/api/staff/voice-nav/demo-state?team=`, {
      headers: { Host: host, Cookie: staffCookie.pair },
    })
    expect(emptyTeam.status).toBe(400)

    // Rejects wrong HTTP method (POST on demo-state) with 405
    const wrongMethod = await demo.app.request(`${origin}/api/staff/voice-nav/demo-state`, {
      method: 'POST',
      headers: {
        Host: host,
        Origin: origin,
        Cookie: staffCookie.pair,
        'x-requested-with': 'backoffice',
      },
    })
    expect(wrongMethod.status).toBe(405)

    // Enforces rate limiter (demo fixture budget is 60 req/min)
    let saw429 = false
    for (let i = 0; i < 65; i++) {
      const res = await demo.app.request(`${origin}/api/staff/voice-nav/demo-state`, {
        headers: { Host: host, Cookie: staffCookie.pair },
      })
      if (res.status === 429) {
        saw429 = true
        break
      }
    }
    expect(saw429).toBe(true)
  })

  test('POST /api/staff/voice-nav/demo-reset enforces Origin, Sec-Fetch-Site, x-requested-with, method, and rate limiting', async () => {
    const { host, origin, demo, staffCookie } = await createAuthenticatedDemo()

    // Rejects cross-origin same-site Origin (different port on 127.0.0.1)
    const otherPort = await demo.app.request(`${origin}/api/staff/voice-nav/demo-reset`, {
      method: 'POST',
      headers: {
        Host: host,
        Cookie: staffCookie.pair,
        'x-requested-with': 'backoffice',
        Origin: 'http://127.0.0.1:3000',
        'Sec-Fetch-Site': 'same-site',
      },
    })
    expect(otherPort.status).toBe(403)

    // Rejects missing Origin header on POST
    const missingOrigin = await demo.app.request(`${origin}/api/staff/voice-nav/demo-reset`, {
      method: 'POST',
      headers: {
        Host: host,
        Cookie: staffCookie.pair,
        'x-requested-with': 'backoffice',
      },
    })
    expect(missingOrigin.status).toBe(403)

    // Rejects missing x-requested-with header
    const missingHeader = await demo.app.request(`${origin}/api/staff/voice-nav/demo-reset`, {
      method: 'POST',
      headers: {
        Host: host,
        Origin: origin,
        Cookie: staffCookie.pair,
      },
    })
    expect(missingHeader.status).toBe(403)

    // Rejects wrong HTTP method (GET on demo-reset) with 405
    const wrongMethod = await demo.app.request(`${origin}/api/staff/voice-nav/demo-reset`, {
      method: 'GET',
      headers: {
        Host: host,
        Cookie: staffCookie.pair,
      },
    })
    expect(wrongMethod.status).toBe(405)

    // Accepts valid same-origin POST
    const okReset = await demo.app.request(`${origin}/api/staff/voice-nav/demo-reset`, {
      method: 'POST',
      headers: {
        Host: host,
        Origin: origin,
        'Sec-Fetch-Site': 'same-origin',
        Cookie: staffCookie.pair,
        'x-requested-with': 'backoffice',
      },
    })
    expect(okReset.status).toBe(204)
    expect(okReset.headers.get('cross-origin-resource-policy')).toBe('same-origin')

    // Enforces rate limiter
    let saw429 = false
    for (let i = 0; i < 65; i++) {
      const res = await demo.app.request(`${origin}/api/staff/voice-nav/demo-reset`, {
        method: 'POST',
        headers: {
          Host: host,
          Origin: origin,
          'Sec-Fetch-Site': 'same-origin',
          Cookie: staffCookie.pair,
          'x-requested-with': 'backoffice',
        },
      })
      if (res.status === 429) {
        saw429 = true
        break
      }
    }
    expect(saw429).toBe(true)
  })
})

describe('Finding 12 (script part): startup stdout does not echo STAFF_NAV_DEMO_CODE from environment', () => {
  test('formatStartupBanner prints that STAFF_NAV_DEMO_CODE is set (never its value) when passcodeFromEnv is true', () => {
    const sentinel = 'env-configured-passcode-sentinel-9876'
    const banner = formatStartupBanner({
      decisionMode: 'mock-decision-navigator (offline demo)',
      localSttAvailable: false,
      origin: 'http://127.0.0.1:8799',
      bootstrap: 'demo-bootstrap-token',
      passcode: sentinel,
      passcodeFromEnv: true,
    })

    expect(banner).not.toContain(sentinel)
    expect(banner).toMatch(/2FA Code\s+.*STAFF_NAV_DEMO_CODE/i)
  })

  test('formatStartupBanner prints the generated demo default passcode when passcodeFromEnv is false', () => {
    const generated = 'a1b2c3'
    const banner = formatStartupBanner({
      decisionMode: 'mock-decision-navigator (offline demo)',
      localSttAvailable: false,
      origin: 'http://127.0.0.1:8799',
      bootstrap: 'demo-bootstrap-token',
      passcode: generated,
      passcodeFromEnv: false,
    })

    expect(banner).toContain(`2FA Code   ${generated}`)
  })

  test('configured code is used by the loopback demo app and stays out of its banner', async () => {
    const code = '835492'
    const { demo } = await createStaffVoiceNavDemoFromEnv({
      env: { STAFF_NAV_DEMO_PORT: '8799', STAFF_NAV_DEMO_CODE: code },
      assets: STUB_ASSETS,
    })
    const banner = formatStartupBanner({ ...demo, origin: 'http://127.0.0.1:8799' })
    expect(banner).not.toContain(code)
    expect(banner).toMatch(/STAFF_NAV_DEMO_CODE/i)
    expect(demo.passcodeFromEnv).toBe(true)
    expect(demo.fixture.tokens.checkStaffPasscode(code)).toBe(true)
    expect(demo.fixture.tokens.checkStaffPasscode('123456')).toBe(false)
  })

  test('the demo generates a six-digit code when the separate demo code is blank', async () => {
    const { demo } = await createStaffVoiceNavDemoFromEnv({
      env: { STAFF_NAV_DEMO_PORT: '8799', STAFF_NAV_DEMO_CODE: '   ', STAFF_PASSCODE: 'login-secret-unused-by-demo' },
      assets: STUB_ASSETS,
    })
    const banner = formatStartupBanner({ ...demo, origin: 'http://127.0.0.1:8799' })
    expect(demo.passcodeFromEnv).toBe(false)
    expect(demo.passcode).toMatch(/^\d{6}$/)
    expect(banner).toContain(`2FA Code   ${demo.passcode}`)
    expect(banner).not.toContain('login-secret-unused-by-demo')
    expect(demo.fixture.tokens.checkStaffPasscode(demo.passcode!)).toBe(true)
  })
})
