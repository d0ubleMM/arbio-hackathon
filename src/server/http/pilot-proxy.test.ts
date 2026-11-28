import type { AddressInfo } from 'node:net'
import { createAdaptorServer } from '@hono/node-server'
import { Hono } from 'hono'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ErrorResponse } from '@core/contracts'
import { browserSetCookie, isPilotApiPath, PILOT_BROWSER_COOKIE, pilotCookieHeader, pilotOriginHeader } from './pilot-proxy'
import { body, createHarness } from './test-support'

interface Seen {
  method: string
  path: string
  query: string
  host: string | undefined
  origin: string | undefined
  cookie: string | undefined
  contentType: string | undefined
  requestedWith: string | undefined
  forwardedFor: string | undefined
  body: string
}

/** A stand-in for the pilot: records what arrives and answers like the pilot does (own Host and Origin only). */
function fakePilot() {
  const seen: Seen[] = []
  const app = new Hono()
  let origin = ''
  app.all('*', async (c) => {
    const url = new URL(c.req.url)
    seen.push({
      method: c.req.method,
      path: url.pathname,
      query: url.search,
      host: c.req.header('host'),
      origin: c.req.header('origin'),
      cookie: c.req.header('cookie'),
      contentType: c.req.header('content-type'),
      requestedWith: c.req.header('x-requested-with'),
      forwardedFor: c.req.header('x-forwarded-for'),
      body: await c.req.text(),
    })
    if (c.req.header('host') !== new URL(origin).host) return c.body(null, 403)
    const sentOrigin = c.req.header('origin')
    if (sentOrigin && sentOrigin !== origin) return c.body(null, 403)
    if (url.pathname === '/api/pilot/login') {
      c.header('set-cookie', 'arbio_staff=pilot-session; Path=/; HttpOnly; SameSite=Strict', { append: true })
      c.header('set-cookie', 'other=1; Path=/', { append: true })
      return c.json({ authenticated: true })
    }
    if (url.pathname === '/api/pilot/away') return c.redirect(`${origin}/api/pilot/desk?x=1`, 302)
    return c.json({ pilot: true, path: url.pathname }, 200, { 'x-pilot': 'yes' })
  })
  const server = createAdaptorServer({ fetch: app.fetch })
  return {
    seen,
    async start(): Promise<string> {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
      return origin
    },
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

async function freePort(): Promise<number> {
  const server = createAdaptorServer({ fetch: () => new Response(null) })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise<void>((resolve) => server.close(() => resolve()))
  return port
}

const pilot = fakePilot()
let pilotUrl = ''
beforeAll(async () => {
  pilotUrl = await pilot.start()
})
afterAll(() => pilot.stop())
afterEach(() => {
  vi.unstubAllEnvs()
  pilot.seen.length = 0
})

function harness(url: string | undefined = pilotUrl) {
  if (url === undefined) vi.stubEnv('PILOT_URL', undefined)
  else vi.stubEnv('PILOT_URL', url)
  return createHarness()
}

const request = (method: string, path: string, headers: Record<string, string> = {}, payload?: string) =>
  new Request(`http://localhost${path}`, { method, headers, ...(payload === undefined ? {} : { body: payload }) })

describe('pilot proxy', () => {
  it('forwards method, path, query, body and the headers the pilot needs, and answers with its response', async () => {
    const h = harness()
    const response = await h.app.fetch(
      request('POST', '/api/pilot/workload/decisions?case=c%201', { 'content-type': 'application/json', 'x-requested-with': 'backoffice', 'x-forwarded-for': '203.0.113.9' }, '{"kind":"decision"}'),
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('x-pilot')).toBe('yes')
    expect(await response.json()).toEqual({ pilot: true, path: '/api/pilot/workload/decisions' })
    expect(pilot.seen).toEqual([
      expect.objectContaining({
        method: 'POST',
        path: '/api/pilot/workload/decisions',
        query: '?case=c%201',
        host: new URL(pilotUrl).host,
        contentType: 'application/json',
        requestedWith: 'backoffice',
        forwardedFor: undefined,
        body: '{"kind":"decision"}',
      }),
    ])
  })

  it('forwards the technician links', async () => {
    const h = harness()
    const response = await h.app.fetch(request('GET', '/api/t/tech-token-1'))
    expect(response.status).toBe(200)
    expect(pilot.seen[0]).toMatchObject({ method: 'GET', path: '/api/t/tech-token-1', cookie: undefined })
  })

  it('never sends the main staff cookie to the pilot, only the pilot session under the name the pilot reads', async () => {
    const h = harness()
    const mainCookie = await h.staffCookie()
    await h.app.fetch(request('GET', '/api/pilot/me', { cookie: `${mainCookie}; ${PILOT_BROWSER_COOKIE}=pilot-session; theme=dark` }))
    await h.app.fetch(request('GET', '/api/pilot/me', { cookie: mainCookie }))
    expect(pilot.seen.map((s) => s.cookie)).toEqual(['arbio_staff=pilot-session', undefined])
    expect(pilot.seen.every((s) => !s.cookie?.includes(mainCookie.split('=')[1] ?? '\u0000'))).toBe(true)
  })

  it('keeps the pilot session under its own name and path, so it cannot replace the main session', async () => {
    const h = harness()
    const response = await h.app.fetch(request('POST', '/api/pilot/login', { 'content-type': 'application/json', 'x-requested-with': 'backoffice' }, '{"passcode":"x"}'))
    expect(response.status).toBe(200)
    expect(response.headers.getSetCookie()).toEqual([`${PILOT_BROWSER_COOKIE}=pilot-session; Path=/api/pilot; HttpOnly; SameSite=Strict`])
  })

  it('hands on a request from this site with the pilot origin, and a foreign origin unchanged', async () => {
    const h = harness()
    const own = await h.app.fetch(request('POST', '/api/pilot/logout', { origin: 'http://localhost', 'x-requested-with': 'backoffice' }, '{}'))
    expect(own.status).toBe(200)
    expect(pilot.seen[0]?.origin).toBe(pilotUrl)
    const foreign = await h.app.fetch(request('POST', '/api/pilot/logout', { origin: 'https://evil.example', 'x-requested-with': 'backoffice' }, '{}'))
    expect(foreign.status).toBe(403)
    expect(pilot.seen[1]?.origin).toBe('https://evil.example')
  })

  it('rewrites a redirect to the pilot origin onto this origin', async () => {
    const h = harness()
    const response = await h.app.fetch(request('GET', '/api/pilot/away'))
    expect(response.status).toBe(302)
    expect(response.headers.get('location')).toBe('/api/pilot/desk?x=1')
  })

  it('does not forward the main guest namespace', async () => {
    const h = harness()
    const response = await h.app.fetch(request('GET', '/api/g/some-guest-token/cases/c1/pilot'))
    expect(response.status).not.toBe(200)
    expect(pilot.seen).toEqual([])
  })

  it('answers 503 with the standard error body when the pilot is not reachable', async () => {
    const h = harness(`http://127.0.0.1:${await freePort()}`)
    const response = await h.app.fetch(request('GET', '/api/pilot/workload', { 'accept-language': 'de-DE' }))
    expect(response.status).toBe(503)
    const error = await body<ErrorResponse>(response)
    expect(error.error.code).toBe('unavailable')
    expect(error.error.message).toBe('Das ist gerade nicht verfügbar. Bitte versuch es später noch einmal.')
  })

  it('answers 503 when PILOT_URL is not a URL', async () => {
    const h = harness('not a url')
    const response = await h.app.fetch(request('GET', '/api/pilot/me'))
    expect(response.status).toBe(503)
  })

  it('refuses a body above the proxy limit before contacting the pilot', async () => {
    const h = harness()
    const response = await h.app.fetch(request('POST', '/api/pilot/cases', { 'content-type': 'application/json', 'content-length': String(64 * 1024 * 1024) }, 'x'))
    expect(response.status).toBe(413)
    expect(pilot.seen).toEqual([])
  })
})

describe('pilot proxy helpers', () => {
  it('knows the pilot API paths', () => {
    expect(isPilotApiPath('/api/pilot/me')).toBe(true)
    expect(isPilotApiPath('/api/t/abc')).toBe(true)
    expect(isPilotApiPath('/api/pilotx')).toBe(false)
    expect(isPilotApiPath('/api/g/abc/cases/c1/pilot')).toBe(false)
    expect(isPilotApiPath('/api/staff/me')).toBe(false)
  })

  it('passes only the pilot session cookie', () => {
    expect(pilotCookieHeader(undefined)).toBeUndefined()
    expect(pilotCookieHeader('arbio_staff=main')).toBeUndefined()
    expect(pilotCookieHeader(`arbio_staff=main; ${PILOT_BROWSER_COOKIE}=p1`)).toBe('arbio_staff=p1')
  })

  it('rewrites only the pilot session cookie and drops its Domain and Path', () => {
    expect(browserSetCookie('arbio_staff=s; Domain=127.0.0.1; Path=/; Secure')).toBe(`${PILOT_BROWSER_COOKIE}=s; Path=/api/pilot; Secure`)
    expect(browserSetCookie('arbio_staff=; Path=/; Max-Age=0')).toBe(`${PILOT_BROWSER_COOKIE}=; Path=/api/pilot; Max-Age=0`)
    expect(browserSetCookie('session=x; Path=/')).toBeUndefined()
  })

  it('maps only this site to the pilot origin', () => {
    expect(pilotOriginHeader(undefined, ['http://localhost'], 'http://127.0.0.1:8801')).toBeUndefined()
    expect(pilotOriginHeader('http://localhost', ['http://localhost'], 'http://127.0.0.1:8801')).toBe('http://127.0.0.1:8801')
    expect(pilotOriginHeader('https://evil.example', ['http://localhost'], 'http://127.0.0.1:8801')).toBe('https://evil.example')
  })
})
