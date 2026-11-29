import { randomUUID } from 'node:crypto'
import { createServer, request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createAdaptorServer } from '@hono/node-server'
import { Hono } from 'hono'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { verifyLoginAttestation } from '../pilot/login-transport'
import type { ErrorResponse } from '@core/contracts'
import * as devRules from '../../../web/src/app/pilotProxyRules'
import { browserSetCookie, isPilotApiPath, MAX_PILOT_BODY_BYTES, PILOT_BROWSER_COOKIE, PILOT_REQUEST_HEADERS, pilotAuthorizationAllowed, pilotCookieHeader, pilotOriginHeader, registerPilotProxy } from './pilot-proxy'
import { repairImportMaxBytes } from '../../shared/repair-import'
import type { AppEnv } from './types'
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
  authorization: string | undefined
  headers: Record<string, string>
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
      authorization: c.req.header('authorization'),
      headers: Object.fromEntries(c.req.raw.headers.entries()),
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
    if (url.pathname === '/api/t/cookie-fixture' || url.pathname === '/api/pilot/g/cookie-fixture/cases/one') {
      c.header('set-cookie','arbio_staff=untrusted; Path=/; HttpOnly')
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

  it('attests the tunnel client or the direct socket peer of pilot login and scopes a public browser cookie to HTTPS', async () => {
    const key = 'proxy-fixture-independent-credential'
    vi.stubEnv('PILOT_URL', pilotUrl)
    vi.stubEnv('PILOT_LOGIN_PROXY_KEY', key)
    const app = createHarness({env:{PUBLIC_BASE_URL:'https://staff.example.test'}}).app
    const headers = {'x-arbio-login-peer':'client-supplied', 'x-forwarded-for':'203.0.113.21'}
    const environment = {incoming:{socket:{remoteAddress:'127.0.0.1'}}}
    const login = () => app.fetch(request('POST','/api/pilot/login',headers,'{}'),environment)
    expect((await app.fetch(request('POST','/api/pilot/%6cogin',headers,'{}'),environment)).status).toBe(404)
    expect(pilot.seen).toHaveLength(0)
    const first = await login()
    expect(first.headers.get('set-cookie')).toMatch(/; Secure/i)
    const peer = () => verifyLoginAttestation(key,pilot.seen.at(-1)?.headers['x-arbio-login-peer'])
    const original = peer()
    expect(original).toMatchObject({secure:true})
    headers['x-forwarded-for'] = '203.0.113.22'
    await login()
    expect(peer()?.bucket).not.toBe(original!.bucket)
    environment.incoming.socket.remoteAddress = '192.0.2.25'
    await login()
    expect(peer()?.bucket).not.toBe(original!.bucket)
    const direct = peer()
    headers['x-forwarded-for'] = '203.0.113.99'
    await login()
    expect(peer()?.bucket).toBe(direct!.bucket)
    await app.fetch(request('POST','/api/pilot/logout',headers,'{}'),environment)
    expect(pilot.seen.at(-1)?.headers['x-arbio-login-peer']).toBeUndefined()
    vi.stubEnv('PILOT_LOGIN_PROXY_KEY',undefined)
    vi.stubEnv('PILOT_DATA_DIR','/nonexistent-pilot-proxy-test')
    expect((await login()).headers.get('set-cookie')).toMatch(/; Secure/i)
    expect(pilot.seen.at(-1)?.headers['x-arbio-login-peer']).toBe('unavailable')
  })

  it('forwards the technician links', async () => {
    const h = harness()
    const response = await h.app.fetch(request('GET', '/api/t/tech-token-1'))
    expect(response.status).toBe(200)
    expect(pilot.seen[0]).toMatchObject({ method: 'GET', path: '/api/t/tech-token-1', cookie: undefined })
  })

  it('isolates guest and technician bearer routes from browser staff cookies in both directions', async () => {
    const h = harness()
    const cookie = 'arbio_staff=main; '+PILOT_BROWSER_COOKIE+'=pilot-session'
    for (const path of ['/api/pilot/g/cookie-fixture/cases/one','/api/t/cookie-fixture','/api/pilot/%67/another/cases/one']) {
      const response = await h.app.fetch(request('GET',path,{cookie}))
      expect(response.status).toBe(200)
      expect(response.headers.getSetCookie()).toEqual([])
      expect(pilot.seen.at(-1)?.cookie).toBeUndefined()
    }
    await h.app.fetch(request('GET','/api/pilot/cases/one/call',{cookie}))
    expect(pilot.seen.at(-1)?.cookie).toBe('arbio_staff=pilot-session')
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

  it('forwards the idempotency, narration language and voice turn headers on the pilot guest and call APIs', async () => {
    const h = harness()
    const turn = { 'idempotency-key': randomUUID(), 'content-language': 'de', 'x-call-id': 'call-1', 'x-turn-id': 'turn-2', 'x-question-id': 'q-3' }
    for (const path of ['/api/pilot/g/guest-token/cases/c1/messages', '/api/pilot/cases/c1/call/turn', '/api/t/tech-token/report']) {
      const response = await h.app.fetch(request('POST', path, { 'content-type': 'application/json', 'x-requested-with': 'backoffice', ...turn }, '{}'))
      expect(response.status).toBe(200)
    }
    expect(pilot.seen.map((s) => s.path)).toEqual(['/api/pilot/g/guest-token/cases/c1/messages', '/api/pilot/cases/c1/call/turn', '/api/t/tech-token/report'])
    for (const seen of pilot.seen) expect(seen.headers).toMatchObject(turn)
  })

  it('forwards Authorization only to the pilot integrations and strips it everywhere else', async () => {
    const h = harness()
    const auth = { authorization: 'Bearer integration-secret', 'content-type': 'application/json' }
    await h.app.fetch(request('POST', '/api/pilot/integrations/meetings', auth, '{}'))
    await h.app.fetch(request('POST', '/api/pilot/integrations/jobs', auth, '{}'))
    await h.app.fetch(request('GET', '/api/pilot/integrations/jobs/ext-7/entry-consent', { authorization: 'Bearer integration-secret' }))
    expect(pilot.seen.map((s) => s.authorization)).toEqual(['Bearer integration-secret', 'Bearer integration-secret', 'Bearer integration-secret'])
    pilot.seen.length = 0
    const stripped = [
      ['GET', '/api/pilot/me'],
      ['POST', '/api/pilot/cases/c1/call/turn'],
      ['GET', '/api/pilot/g/guest-token/cases/c1'],
      ['GET', '/api/t/tech-token'],
      ['GET', '/api/pilot/integrations/meetings'],
      ['POST', '/api/pilot/integrations/jobs/ext-7/entry-consent'],
      ['POST', '/api/pilot/integrations/meetings/extra'],
      ['GET', '/api/pilot/integrations/jobs/ext-7/entry-consent/more'],
    ] as const
    for (const [method, path] of stripped) await h.app.fetch(request(method, path, method === 'POST' ? auth : { authorization: auth.authorization }, method === 'POST' ? '{}' : undefined))
    expect(pilot.seen).toHaveLength(stripped.length)
    expect(pilot.seen.map((s) => s.authorization)).toEqual(stripped.map(() => undefined))
  })

  it('never proxies the main guest namespace, also not the pilot legacy alias or a dot segment', async () => {
    const h = harness()
    for (const path of ['/api/g/some-guest-token/cases/c1', '/api/g/some-guest-token/cases/c1/messages', '/api/pilot/../g/some-guest-token/cases/c1']) {
      await h.app.fetch(request('GET', path))
    }
    expect(pilot.seen).toEqual([])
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

describe('technician recording proxy', () => {
  const path = '/api/t/' + 'a'.repeat(43) + '/video'
  const headers = { 'content-type': 'video/quicktime', origin: 'http://localhost' }

  it('checks the declared repair limit before contacting the pilot and keeps the default for other routes and methods', async () => {
    const h = harness()
    for (const [method, target, max] of [
      ['POST', path, repairImportMaxBytes],
      ['PUT', path, MAX_PILOT_BODY_BYTES],
      ['POST', path + '/extra', MAX_PILOT_BODY_BYTES],
      ['POST', path.replace('aaaa', 'ab.c'), MAX_PILOT_BODY_BYTES],
      ['POST', '/api/pilot/g/guest/cases/one/video', MAX_PILOT_BODY_BYTES],
    ] as const) {
      const response = await h.app.fetch(request(method, target, { ...headers, 'content-length': String(max + 1) }, 'x'))
      expect(response.status).toBe(413)
    }
    expect(pilot.seen).toEqual([])
  })

  it('stops an unknown-length stream at the byte cap and cancels the source', async () => {
    const app = new Hono<AppEnv>()
    const received: number[] = []
    const cancelled = vi.fn()
    const send: typeof fetch = async (_url, init) => {
      const reader = (init?.body as ReadableStream<Uint8Array>).getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return new Response(null, { status: 201 })
        received.push(value.byteLength)
      }
    }
    registerPilotProxy(app, { fetch: send, maxBodyBytes: 16 })
    const source = new ReadableStream<Uint8Array>({ pull(c) { c.enqueue(new Uint8Array(8)) }, cancel: cancelled })
    const response = await app.request(path, { method: 'POST', headers, body: source, duplex: 'half' })
    expect(response.status).toBe(413)
    expect(received).toEqual([8, 8])
    expect(cancelled).toHaveBeenCalledOnce()
  })

  it('streams large camera uploads between real servers and delivers size or grant errors while the caller is sending', async () => {
    const received = new Map<string, number>()
    let excessiveClosed = false
    let upstreamInterrupted = false
    let forwarded: import('node:http').IncomingHttpHeaders = {}
    const upstream = createServer(async (req, res) => {
      if (req.url?.endsWith('?rejected')) { res.writeHead(401).end('expired'); return }
      if (req.url?.endsWith('?large')) req.once('close', () => { excessiveClosed = true })
      if (req.url?.endsWith('?cancel')) req.once('close', () => { upstreamInterrupted = !req.complete })
      forwarded = req.headers
      const target = req.url!
      let bytes = 0
      try {
        for await (const chunk of req) {
          bytes += chunk.length
          received.set(target, bytes)
        }
      }
      catch { return } // The proxy closes an incomplete upload when the size cap is reached.
      res.writeHead(201).end(String(bytes))
    })
    const main = new Hono<AppEnv>()
    const server = createAdaptorServer({ fetch: main.fetch })
    const listen = async (s: typeof upstream | typeof server) => {
      await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve))
      return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
    }
    const pilotOrigin = await listen(upstream)
    registerPilotProxy(main, { pilotUrl: pilotOrigin })
    const mainOrigin = await listen(server)
    try {
      const open = (suffix: string) => {
        const req = httpRequest(mainOrigin + path + suffix, { method: 'POST', headers: {
          ...headers, origin: mainOrigin, authorization: 'Bearer main-only', cookie: 'arbio_staff=main-only',
        } })
        const response = new Promise<{ status?: number; body: string }>((resolve, reject) => {
          req.on('error', reject)
          req.on('response', async res => {
            try {
              const chunks = []
              for await (const chunk of res) chunks.push(chunk)
              resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() })
            } catch (error) { reject(error) }
          })
        })
        req.write(Buffer.from([1]))
        return { req, response }
      }
      const upload = open('')
      await vi.waitFor(() => expect(received.get(path)).toBe(1), { timeout: 4000 })
      upload.req.end(Buffer.alloc(MAX_PILOT_BODY_BYTES))
      expect(await upload.response).toEqual({ status: 201, body: String(MAX_PILOT_BODY_BYTES + 1) })
      expect(forwarded).toMatchObject({ origin: pilotOrigin, 'content-type': 'video/quicktime' })
      expect(forwarded.cookie).toBeUndefined()
      expect(forwarded.authorization).toBeUndefined()

      const excessive = open('?large')
      const block = Buffer.alloc(1024 * 1024)
      for (let offset = 0; offset < repairImportMaxBytes; offset += block.length) excessive.req.write(block)
      excessive.req.end()
      const overLimit = await excessive.response
      expect(overLimit.status).toBe(413)
      expect(JSON.parse(overLimit.body).error.code).toBe('too_large')
      await vi.waitFor(() => expect(excessiveClosed).toBe(true), { timeout: 4000 })
      expect(received.get(path + '?large')).toBeLessThanOrEqual(repairImportMaxBytes)

      const rejected = open('?rejected')
      try { expect(await rejected.response).toEqual({ status: 401, body: 'expired' }) }
      finally { rejected.req.destroy() }

      const interrupted = open('?cancel')
      const clientFailure = interrupted.response.catch(error => error)
      await vi.waitFor(() => expect(received.get(path + '?cancel')).toBe(1), { timeout: 4000 })
      interrupted.req.destroy()
      expect(await clientFailure).toBeInstanceOf(Error)
      await vi.waitFor(() => expect(upstreamInterrupted).toBe(true), { timeout: 4000 })
    } finally {
      for (const s of [server, upstream]) {
        if ('closeAllConnections' in s) s.closeAllConnections()
        await new Promise<void>(resolve => s.close(() => resolve()))
      }
    }
  })
})

describe('pilot assistant camera uploads', () => {
  const path = '/api/pilot/g/guest/cases/one/pilot/realtime/still'
  const origin = 'https://main.example'
  const bytes = 1024 * 1024

  it('limits the decoded frame path to 1 MiB and forwards the call and selection headers', async () => {
    const upstream = vi.fn<typeof fetch>(async (_url, init) => Response.json({bytes:(init?.body as ArrayBuffer).byteLength}))
    const app = new Hono<AppEnv>()
    registerPilotProxy(app,{pilotUrl:'http://127.0.0.1:8801',fetch:upstream})
    const id = randomUUID()
    const headers = {'content-type':'image/jpeg','idempotency-key':id,'x-call-id':id,origin}
    for (const framePath of [path, path.replace('still','%73till'), path + '/']) {
      const tooBig = await app.request(origin + framePath, {
        method:'POST',headers,body:new Uint8Array(bytes + 1),
      })
      expect(tooBig.status).toBe(413)
    }
    expect(upstream).not.toHaveBeenCalled()
    const ok = await app.request(origin + path, {method:'POST',headers,body:new Uint8Array(bytes)})
    expect(await ok.json()).toEqual({bytes})
    const [target, sent] = upstream.mock.calls[0]
    expect(new URL(String(target)).pathname).toBe(path)
    expect(new Headers(sent?.headers).get('x-call-id')).toBe(id)
    expect(new Headers(sent?.headers).get('Idempotency-Key')).toBe(id)
    expect(new Headers(sent?.headers).get('Content-Type')).toBe('image/jpeg')
    const ordinary = await app.request(origin + '/api/pilot/g/guest/cases/one/pilot/media',{
      method:'POST',headers,body:new Uint8Array(bytes + 1),
    })
    expect(await ordinary.json()).toEqual({bytes:bytes + 1})
  })

  it('holds four slots through request buffering and upstream processing, then admits a retry', async () => {
    let entered!: () => void, release!: () => void
    const forwarding = new Promise<void>(ok => {entered = ok})
    const wait = new Promise<void>(ok => {release = ok})
    const upstream = vi.fn<typeof fetch>(async () => { entered(); await wait; return new Response(null,{status:204}) })
    const app = new Hono<AppEnv>()
    registerPilotProxy(app,{pilotUrl:'http://127.0.0.1:8801',fetch:upstream})
    const pending = Array.from({length:4}, () => {
      const stop = new AbortController()
      let enteredBody!: () => void, supply!: () => void
      const reading = new Promise<void>(ok => {enteredBody = ok})
      const supplied = new Promise<void>(ok => {supply = ok})
      const body = new ReadableStream<Uint8Array>({async pull(controller) {
        enteredBody()
        await supplied
        if (stop.signal.aborted) return
        controller.enqueue(new Uint8Array([1]))
        controller.close()
      }},{highWaterMark:0})
      const req = new Request(origin+path,{method:'POST',body,duplex:'half',signal:stop.signal})
      return {reading,supply,stop,done:app.fetch(req)}
    })
    const extra = () => app.request(origin + path, {method:'POST',body:'frame'})
    try {
      await Promise.all(pending.map(p => p.reading))
      const busy = await extra()
      expect(busy.status).toBe(429)
      expect(busy.headers.get('Retry-After')).toBe('2')
      expect(upstream).not.toHaveBeenCalled()
      pending[0].stop.abort()
      expect((await pending[0].done).status).toBe(408)
      const replacement = extra()
      await forwarding
      pending.forEach(p => p.supply())
      expect((await extra()).status).toBe(429)
      release()
      expect((await replacement).status).toBe(204)
    } finally { pending.forEach(p => p.supply()); release() }
    expect((await Promise.all(pending.slice(1).map(p => p.done))).every(r => r.status === 204)).toBe(true)
    expect((await extra()).status).toBe(204)
  })

  it('gives the Pilot its own processing deadline after the mobile upload finishes', async () => {
    const uploadDeadline = new AbortController()
    const processingDeadline = new AbortController()
    const timer = vi.spyOn(AbortSignal, 'timeout')
      .mockReturnValueOnce(uploadDeadline.signal)
      .mockReturnValueOnce(processingDeadline.signal)
    try {
      const upstream = vi.fn<typeof fetch>(async (_target, init) => {
        uploadDeadline.abort()
        expect(init?.signal?.aborted).toBe(false)
        processingDeadline.abort()
        expect(init?.signal?.aborted).toBe(true)
        return new Response(null,{status:204})
      })
      const app = new Hono<AppEnv>()
      registerPilotProxy(app,{pilotUrl:'http://127.0.0.1:8801',fetch:upstream})
      expect((await app.request(origin+path,{method:'POST',body:'frame'})).status).toBe(204)
      expect(upstream).toHaveBeenCalledTimes(1)
      expect(timer.mock.calls).toEqual([[45_000], [45_000]])
    } finally { timer.mockRestore() }
  })

  it('continues to propagate a real guest disconnect during Pilot processing', async () => {
    const guest = new AbortController()
    const upstreamAborted: (boolean | undefined)[] = []
    const upstream = vi.fn<typeof fetch>(async (_target, init) => {
      upstreamAborted.push(init?.signal?.aborted)
      guest.abort()
      upstreamAborted.push(init?.signal?.aborted)
      throw guest.signal.reason
    })
    const app = new Hono<AppEnv>()
    registerPilotProxy(app, { pilotUrl: 'http://127.0.0.1:8801', fetch: upstream })
    const result = await app.request(origin + path, { method: 'POST', body: 'frame', signal: guest.signal })
    expect(result.status).toBe(503)
    expect(upstreamAborted).toEqual([false, true])
    expect(upstream).toHaveBeenCalledTimes(1)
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

  it('allows Authorization only on the integration paths with their methods', () => {
    expect(pilotAuthorizationAllowed('POST', '/api/pilot/integrations/meetings')).toBe(true)
    expect(pilotAuthorizationAllowed('post', '/api/pilot/integrations/jobs')).toBe(true)
    expect(pilotAuthorizationAllowed('GET', '/api/pilot/integrations/jobs/x/entry-consent')).toBe(true)
    expect(pilotAuthorizationAllowed('GET', '/api/pilot/integrations/jobs')).toBe(false)
    expect(pilotAuthorizationAllowed('DELETE', '/api/pilot/integrations/jobs/x/entry-consent')).toBe(false)
    expect(pilotAuthorizationAllowed('GET', '/api/pilot/integrations/jobs/x/y/entry-consent')).toBe(false)
    expect(pilotAuthorizationAllowed('POST', '/api/pilot/cases/c1/call/turn')).toBe(false)
  })

  it('applies the same rules as the Vite dev proxy', () => {
    expect([...devRules.PILOT_REQUEST_HEADERS]).toEqual([...PILOT_REQUEST_HEADERS])
    const samples = ['/api/pilot', '/api/pilot/me', '/api/t/x', '/api/g/x', '/api/pilotx', '/api/pilot/integrations/meetings', '/api/pilot/integrations/jobs', '/api/pilot/integrations/jobs/a/entry-consent']
    for (const path of samples) {
      expect(devRules.isPilotApiPath(path)).toBe(isPilotApiPath(path))
      for (const method of ['GET', 'POST', 'HEAD']) expect(devRules.pilotAuthorizationAllowed(method, path)).toBe(pilotAuthorizationAllowed(method, path))
    }
    expect(devRules.pilotForwardedHeaderNames('GET', '/api/pilot/me')).not.toContain('authorization')
    expect(devRules.pilotForwardedHeaderNames('POST', '/api/pilot/integrations/meetings')).toContain('authorization')
  })

  it('passes only the pilot session cookie', () => {
    expect(pilotCookieHeader(undefined)).toBeUndefined()
    expect(pilotCookieHeader('arbio_staff=main')).toBeUndefined()
    expect(pilotCookieHeader(`arbio_staff=main; ${PILOT_BROWSER_COOKIE}=p1`)).toBe('arbio_staff=p1')
  })

  it('rewrites only the pilot session cookie and drops its Domain and Path', () => {
    expect(browserSetCookie('arbio_staff=s; Domain=127.0.0.1; Path=/; Secure')).toBe(`${PILOT_BROWSER_COOKIE}=s; Path=/api/pilot; Secure`)
    expect(browserSetCookie('arbio_staff=; Path=/; Max-Age=0')).toBe(`${PILOT_BROWSER_COOKIE}=; Path=/api/pilot; Max-Age=0`)
    expect(browserSetCookie('arbio_pilot_direct=; Path=/; Max-Age=0')).toBe(`${PILOT_BROWSER_COOKIE}=; Path=/api/pilot; Max-Age=0`)
    expect(browserSetCookie('arbio_pilot_direct=standalone-migration; Path=/')).toBeUndefined()
    expect(browserSetCookie('session=x; Path=/')).toBeUndefined()
  })

  it('maps only this site to the pilot origin', () => {
    expect(pilotOriginHeader(undefined, ['http://localhost'], 'http://127.0.0.1:8801')).toBeUndefined()
    expect(pilotOriginHeader('http://localhost', ['http://localhost'], 'http://127.0.0.1:8801')).toBe('http://127.0.0.1:8801')
    expect(pilotOriginHeader('https://evil.example', ['http://localhost'], 'http://127.0.0.1:8801')).toBe('https://evil.example')
  })
})
