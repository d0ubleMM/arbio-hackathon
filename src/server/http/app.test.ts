import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Hono } from 'hono'
import { asId, ROUTES } from '@core/contracts'
import type { DevLinksResponse, DevOutboxResponse, ErrorResponse, MediaId } from '@core/contracts'
import { asPublicRequest } from './app'
import { extendDirective } from './headers'
import { body, createHarness, GOOD_SIGNATURE, json } from './test-support'

const tick = () => new Promise((resolve) => setTimeout(resolve, 10))

describe('webhooks', () => {
  const inbound = (headers: Record<string, string>, body: string) =>
    new Request('http://localhost/webhooks/vonage/inbound', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body })
  // A webhook is only looked at when a provider with a signature secret is configured (see webhooks.test.ts for
  // every other configuration); the harness channel stands in for the provider's signature check.
  const withProvider = () => createHarness({ env: { VONAGE_APPLICATION_ID: 'app', VONAGE_PRIVATE_KEY_PATH: '/nonexistent.key', VONAGE_SIGNATURE_SECRET: 'test-signature-secret-0123456789abcdef' } })

  it('refuses a bad signature before parsing and flags it', async () => {
    const h = withProvider()
    const response = await h.app.fetch(inbound({ 'x-test-signature': 'forged' }, '{"messages":["hi"]}'))
    expect(response.status).toBe(401)
    expect(h.engine.events.map((event) => event.payload)).toEqual([
      { type: 'security.flagged', kind: 'webhook_signature_invalid', detail: 'vonage_inbound' },
    ])
    await tick()
    expect(h.engine.calls.some((call) => call.method === 'handleContractorMessages')).toBe(false)
  })

  it('checks the signature over the raw bytes and hands parsed messages to the engine', async () => {
    const h = withProvider()
    const response = await h.app.fetch(inbound({ 'x-test-signature': GOOD_SIGNATURE }, '{"messages":["Bin um 15 Uhr da"]}'))
    expect(response.status).toBe(200)
    expect(new TextDecoder().decode(h.channel.verified[0]?.rawBody)).toBe('{"messages":["Bin um 15 Uhr da"]}')
    await tick()
    const call = h.engine.calls.find((item) => item.method === 'handleContractorMessages')
    expect(call?.input).toEqual([{ providerMessageId: 'p0', fromE164: '+491555550151', at: '1970-01-01T00:00:00.000Z', text: 'Bin um 15 Uhr da' }])
  })

  it('answers 400 for a signed body that is not JSON, and accepts status updates', async () => {
    const h = withProvider()
    expect((await h.app.fetch(inbound({ 'x-test-signature': GOOD_SIGNATURE }, 'not json'))).status).toBe(400)
    const status = await h.app.fetch(new Request('http://localhost/webhooks/vonage/status', { method: 'POST', headers: { 'x-test-signature': GOOD_SIGNATURE }, body: '{}' }))
    expect(status.status).toBe(200)
  })

  it('flags repeated forgeries at most once per interval', async () => {
    const h = withProvider()
    for (let i = 0; i < 3; i += 1) await h.app.fetch(inbound({}, '{}'))
    expect(h.engine.events).toHaveLength(1)
  })
})

describe('signed media links', () => {
  it('serves bytes only with a valid signature, as an attachment', async () => {
    const h = createHarness()
    const stored = await h.deps.media.put({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), mime: 'image/jpeg', kind: 'photo', origin: 'guest', capturedLive: false })
    const query = h.deps.tokens.signMediaAccess(stored.id, 'contractor', 300)
    const ok = await h.app.fetch(json('GET', `/media/${stored.id}?${query}`))
    expect(ok.status).toBe(200)
    expect(ok.headers.get('content-type')).toBe('image/jpeg')
    expect(ok.headers.get('content-disposition')).toContain('attachment')
    expect(ok.headers.get('x-content-type-options')).toBe('nosniff')
    expect(ok.headers.get('content-security-policy')).toContain('sandbox')
    const other = h.deps.tokens.signMediaAccess(asId<MediaId>('media_other'), 'contractor', 300)
    expect((await h.app.fetch(json('GET', `/media/${stored.id}?${other}`))).status).toBe(404)
    expect((await h.app.fetch(json('GET', `/media/${stored.id}`))).status).toBe(404)
  })
})

describe('demo helpers', () => {
  it('exist only in demo mode', async () => {
    const off = createHarness({ demo: false })
    expect((await off.app.fetch(json('GET', '/api/dev/links'))).status).toBe(404)
    const on = createHarness()
    const links = await body<DevLinksResponse>(await on.app.fetch(json('GET', '/api/dev/links')))
    expect(links.staffUrl).toBe('http://localhost:8787/staff')
    expect(links.links.map((link) => link.reservationId)).toEqual(['r_now', 'r_south', 'r_next', 'r_later'])
    const url = new URL(links.links[0]?.url ?? '')
    expect(url.pathname.startsWith('/c/')).toBe(true)
    const token = decodeURIComponent(url.pathname.slice(3))
    expect((await on.app.fetch(json('GET', `/api/g/${token}`))).status).toBe(200)
  })

  it('reset, simulate a contractor reply and show the outbox', async () => {
    const h = createHarness()
    expect((await h.app.fetch(json('POST', '/api/dev/reset', {}))).status).toBe(200)
    expect((await h.app.fetch(json('POST', '/api/dev/contractor-reply', { contractorId: 'c_plumber', text: 'Done' }))).status).toBe(200)
    expect((await h.app.fetch(json('POST', '/api/dev/contractor-reply', { contractorId: 'c_nobody', text: 'Done' }))).status).toBe(404)
    expect((await h.app.fetch(json('POST', '/api/dev/contractor-reply', { contractorId: 'c_plumber' }))).status).toBe(400)
    expect(h.demoCalls).toEqual(['reset', 'contractor:+491555550151:Done'])
    const outbox = await body<DevOutboxResponse>(await h.app.fetch(json('GET', '/api/dev/outbox')))
    expect(outbox.messages[0]?.to).toBe('c_plumber')
  })
})

describe('mounts', () => {
  it('forward the unchanged request under their path, including parameter paths', async () => {
    const sim = new Hono()
    sim.post('/api/dev/sim/clock', (c) => c.json({ ok: true, now: 'then' }))
    const voice = new Hono()
    voice.get('/api/g/:token/cases/:caseId/call', (c) => c.json({ token: c.req.param('token') }))
    const h = createHarness({ mount: [{ path: '/api/dev/sim', app: sim }, { path: '/api/g/:token/cases/:caseId/call', app: voice }] })
    const clock = await h.app.fetch(json('POST', '/api/dev/sim/clock', { now: '2026-11-28T10:00:00Z' }))
    expect(await clock.json()).toEqual({ ok: true, now: 'then' })
    expect(clock.headers.get('x-content-type-options')).toBe('nosniff')
    const call = await h.app.fetch(json('GET', '/api/g/abc/cases/case_1/call'))
    expect(await call.json()).toEqual({ token: 'abc' })
    expect((await h.app.fetch(json('GET', '/api/dev/simulator'))).status).toBe(404)
  })
})

describe('cross-cutting behaviour', () => {
  it('answers health with security headers and no-store', async () => {
    const h = createHarness()
    const response = await h.app.fetch(json('GET', '/healthz'))
    expect(await response.json()).toEqual({ ok: true })
    expect(response.headers.get('content-security-policy')).toContain("default-src 'self'")
    expect(response.headers.get('x-frame-options')).toBe('DENY')
    expect(response.headers.get('cache-control')).toBe('no-store')
  })

  it('adds CSP sources for the video provider', async () => {
    const h = createHarness({ app: { csp: { script: ['https://video.standard.vonage.com'], connect: ['https:', 'wss:'] } } })
    const csp = (await h.app.fetch(json('GET', '/healthz'))).headers.get('content-security-policy') ?? ''
    expect(csp).toMatch(/script-src 'self' https:\/\/video\.standard\.vonage\.com/)
    expect(csp).toMatch(/connect-src [^;]* https: wss:/)
    expect(() => createHarness({ app: { csp: { script: ["'unsafe-inline'"] } } })).toThrow(TypeError)
    expect(extendDirective("a 'self'; b 'self'", 'b', ['x'])).toBe("a 'self'; b 'self' x")
  })

  it('answers unknown API paths with a JSON 404 in the guest\'s language', async () => {
    const h = createHarness()
    const response = await h.app.fetch(json('GET', '/api/nothing', undefined, { 'accept-language': 'de-DE,de;q=0.9' }))
    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({ error: { code: 'not_found', message: 'Das haben wir nicht gefunden.' } })
  })

  it('refuses state-changing API requests from another site', async () => {
    const h = createHarness()
    const caseId = await h.engine.openCase({ reservationId: asId('r_now'), channel: 'web' })
    const response = await h.app.fetch(json('POST', `/api/g/${h.guestToken('r_now')}/cases/${caseId}/human`, {}, { 'sec-fetch-site': 'cross-site' }))
    expect(response.status).toBe(403)
  })

  it('turns failures into a generic 500 without internals', async () => {
    const h = createHarness()
    const caseId = await h.engine.openCase({ reservationId: asId('r_now'), channel: 'web' })
    h.engine.submit = async () => {
      throw new Error('database file /var/secret.sqlite is locked')
    }
    const response = await h.app.fetch(json('POST', `/api/g/${h.guestToken('r_now')}/cases/${caseId}/human`, {}))
    expect(response.status).toBe(500)
    const text = await response.text()
    expect(text).not.toContain('sqlite')
    expect((JSON.parse(text) as ErrorResponse).error.code).toBe('internal')
  })

  it('logs method, route name, status and duration only', async () => {
    const h = createHarness()
    const token = h.guestToken('r_now')
    await h.app.fetch(json('GET', `/api/g/${token}`))
    const line = h.logger.calls.find((call) => call.message === 'http.request')
    expect(line?.fields).toEqual({ method: 'GET', route: 'guestHome', status: 200, ms: expect.any(Number) })
    expect(JSON.stringify(h.logger.calls)).not.toContain(token)
  })

  it('rate-limits per client address', async () => {
    const h = createHarness({ rateCapacity: 2 })
    const statuses: number[] = []
    for (let i = 0; i < 3; i += 1) statuses.push((await h.app.fetch(json('GET', '/healthz', undefined, { 'x-forwarded-for': '10.9.9.9' }))).status)
    expect(statuses).toEqual([200, 200, 429])
    expect((await h.app.fetch(json('GET', '/healthz', undefined, { 'x-forwarded-for': '10.9.9.8' }))).status).toBe(200)
  })
})

describe('web client', () => {
  let dir: string | undefined
  afterEach(() => {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
    dir = undefined
  })

  it('serves files, falls back to index.html for client routes and never for API paths', async () => {
    dir = mkdtempSync(join(tmpdir(), 'arbio-web-'))
    mkdirSync(join(dir, 'assets'))
    writeFileSync(join(dir, 'index.html'), '<!doctype html><title>app</title>')
    writeFileSync(join(dir, 'assets', 'main.js'), 'console.log(1)')
    const h = createHarness({ app: { webDistDir: dir } })
    const page = await h.app.fetch(json('GET', '/staff/case/abc'))
    expect(page.status).toBe(200)
    expect(await page.text()).toContain('<title>app</title>')
    const asset = await h.app.fetch(json('GET', '/assets/main.js'))
    expect(await asset.text()).toBe('console.log(1)')
    expect(asset.headers.get('cache-control')).toContain('immutable')
    expect((await h.app.fetch(json('GET', '/assets/missing.js'))).status).toBe(404)
    const api = await h.app.fetch(json('GET', '/api/unknown'))
    expect(api.headers.get('content-type')).toContain('application/json')
  })
})

describe('route table', () => {
  const PARAMS: Record<string, string> = {
    token: 'tok',
    caseId: 'case_x',
    mediaId: 'media_x',
    questionId: 'q_x',
    knowledgeId: 'k_x',
    ruleProposalId: 'r_x',
    report: 'punctuality',
  }

  it('registers every route of ROUTES under its own name', async () => {
    const h = createHarness()
    const unhandled: string[] = []
    for (const [name, route] of Object.entries(ROUTES)) {
      const path = route.path.replace(/:([A-Za-z]+)/g, (_match, param: string) => PARAMS[param] ?? 'x')
      await h.app.fetch(new Request(`http://localhost${path}`, { method: route.method }))
      const logged = h.logger.calls.filter((call) => call.message === 'http.request').at(-1)
      if (logged?.fields.route !== name) unhandled.push(name)
    }
    expect(unhandled).toEqual([])
  })
})

describe('public origin for mounts', () => {
  it('hands a request from the public site on with the public origin, and leaves others as they are', async () => {
    const echo = new Hono()
    echo.all('/api/g/:token/cases/:caseId/call/*', async (c) => c.json({ origin: new URL(c.req.url).origin, body: await c.req.text() }))
    const h = createHarness({ env: { PUBLIC_BASE_URL: 'https://demo.example.org' }, mount: [{ path: '/api/g/:token/cases/:caseId/call', app: echo }] })
    const send = (origin: string) => h.app.fetch(new Request('http://demo.example.org/api/g/t/cases/c/call/turn', { method: 'POST', headers: { origin }, body: 'hello' }))
    expect(await (await send('https://demo.example.org')).json()).toEqual({ origin: 'https://demo.example.org', body: 'hello' })
    expect(await (await send('https://evil.example')).json()).toEqual({ origin: 'http://demo.example.org', body: 'hello' })
    const local = new Request('http://localhost:8787/x?y=1', { headers: { origin: 'https://demo.example.org' } })
    expect(asPublicRequest(local, 'https://demo.example.org').url).toBe('https://demo.example.org/x?y=1')
    expect(asPublicRequest(local, 'http://localhost:8787')).toBe(local)
  })
})
