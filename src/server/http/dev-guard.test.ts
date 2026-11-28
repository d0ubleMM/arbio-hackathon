import type { AddressInfo } from 'node:net'
import { request } from 'node:http'
import { serve } from '@hono/node-server'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { addressKey, clientAddress, isDirectLocalRequest } from './client-address'
import { body, createHarness, json, LOCAL_ENV, type Harness } from './test-support'
import type { DevLinksResponse } from '@core/contracts'

const env = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } })
const local = (headers: Record<string, string> = {}) => new Headers({ host: 'localhost:8787', ...headers })

describe('what counts as a request made directly on this machine (access-2, storage-4, inbound-10)', () => {
  it('a loopback socket, a Host that names this machine and no proxy headers', () => {
    expect(isDirectLocalRequest(env('127.0.0.1'), local())).toBe(true)
    expect(isDirectLocalRequest(env('::1'), new Headers({ host: '[::1]:8787' }))).toBe(true)
    expect(isDirectLocalRequest(env('::ffff:127.0.0.1'), new Headers({ host: '127.0.0.1:8787' }))).toBe(true)
    // The dev page behind the Vite proxy keeps its own host and origin.
    expect(isDirectLocalRequest(env('127.0.0.1'), new Headers({ host: 'localhost:5173', origin: 'http://localhost:5173' }))).toBe(true)
    expect(isDirectLocalRequest(env('127.0.0.1'), new Headers({ host: 'LOCALHOST' }))).toBe(true)
  })

  it('not a request through a tunnel or proxy, whichever of its headers it carries', () => {
    for (const name of ['cf-connecting-ip', 'cf-ray', 'cdn-loop', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded']) {
      expect(isDirectLocalRequest(env('127.0.0.1'), local({ [name]: 'x' })), name).toBe(false)
    }
    expect(isDirectLocalRequest(env('203.0.113.7'), local())).toBe(false)
    expect(isDirectLocalRequest({}, local())).toBe(false)
  })

  it('not a loopback request whose Host names another machine: a re-bound page name or a forwarder without headers', () => {
    expect(isDirectLocalRequest(env('127.0.0.1'), new Headers())).toBe(false)
    for (const host of ['demo.trycloudflare.com', 'attacker.example:8787', 'localhost.attacker.example', '127.0.0.1.attacker.example', '192.168.1.20:8787', 'localhost:8787@attacker.example', 'localhost:', '']) {
      expect(isDirectLocalRequest(env('127.0.0.1'), new Headers({ host })), host).toBe(false)
    }
  })

  it('not a request a page of another site makes: an Origin, if present, has to be on this machine', () => {
    expect(isDirectLocalRequest(env('127.0.0.1'), local({ origin: 'http://127.0.0.1:8787' }))).toBe(true)
    for (const origin of ['https://attacker.example', 'http://localhost.attacker.example', 'null', 'file://', 'ftp://localhost']) {
      expect(isDirectLocalRequest(env('127.0.0.1'), local({ origin })), origin).toBe(false)
    }
  })
})

/** A request as cloudflared delivers it: loopback socket, the public host name, the edge's headers. */
function tunnelled(method: string, url: string, payload?: unknown, headers: Record<string, string> = {}): Request {
  return json(method, url, payload, {
    host: 'demo.trycloudflare.com',
    'cf-connecting-ip': '203.0.113.7',
    'cf-ray': '8f1c2d3e4f5a6b7c-TXL',
    'cdn-loop': 'cloudflare; loops=1',
    'x-forwarded-for': '203.0.113.7',
    'x-forwarded-proto': 'https',
    ...headers,
  })
}

async function tunnelSession(h: Harness): Promise<string> {
  const response = await h.app.fetch(tunnelled('POST', '/api/staff/login', { passcode: 'test-passcode-1234' }, { 'x-requested-with': 'backoffice' }), LOCAL_ENV)
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  if (cookie === undefined) throw new Error('login through the tunnel failed')
  return cookie
}

describe('the demo routes answer this machine only (inbound-9)', () => {
  function withSim(): { h: Harness; reached: string[] } {
    const reached: string[] = []
    const sim = new Hono()
    sim.all('/api/dev/sim/*', (c) => {
      reached.push(new URL(c.req.url).pathname)
      return c.json({ ok: true })
    })
    return { h: createHarness({ mount: [{ path: '/api/dev/sim', app: sim }] }), reached }
  }

  it('through the tunnel they are refused, also with a back-office session, and the replayer routes behind them too', async () => {
    const { h, reached } = withSim()
    const cookie = await tunnelSession(h)
    const staff = { cookie, 'x-requested-with': 'backoffice' }
    const statuses = await Promise.all([
      h.app.fetch(tunnelled('GET', '/api/dev/links', undefined, { cookie }), LOCAL_ENV),
      h.app.fetch(tunnelled('GET', '/api/dev/outbox', undefined, { cookie }), LOCAL_ENV),
      h.app.fetch(tunnelled('POST', '/api/dev/reset', {}, staff), LOCAL_ENV),
      h.app.fetch(tunnelled('POST', '/api/dev/contractor-reply', { contractorId: 'c_plumber', text: 'Done' }, staff), LOCAL_ENV),
      h.app.fetch(tunnelled('POST', '/api/dev/sim/event', { id: 'e1' }, staff), LOCAL_ENV),
      h.app.fetch(tunnelled('POST', '/api/dev/sim/clock', { now: '2026-11-28T10:00:00Z' }, staff), LOCAL_ENV),
      h.app.fetch(tunnelled('POST', '/api/dev/sim/reset', {}, staff), LOCAL_ENV),
      h.app.fetch(tunnelled('GET', '/api/dev/links'), LOCAL_ENV),
    ]).then((responses) => responses.map((response) => response.status))
    expect(statuses).toEqual([403, 403, 403, 403, 403, 403, 403, 403])
    expect(h.demoCalls).toEqual([])
    expect(reached).toEqual([])
  })

  it('the back office itself stays usable through the tunnel', async () => {
    const { h } = withSim()
    const cookie = await tunnelSession(h)
    expect((await h.app.fetch(tunnelled('GET', '/api/staff/me', undefined, { cookie }), LOCAL_ENV)).status).toBe(200)
    expect((await h.app.fetch(tunnelled('GET', '/api/staff/inbox', undefined, { cookie }), LOCAL_ENV)).status).toBe(200)
    expect((await h.app.fetch(tunnelled('GET', `/api/g/${h.guestToken('r_now')}`), LOCAL_ENV)).status).toBe(200)
  })

  it('from this machine they work without a session, as the replayer and the dev page use them', async () => {
    const { h, reached } = withSim()
    const links = await h.app.fetch(json('GET', '/api/dev/links'))
    expect(links.status).toBe(200)
    expect((await body<DevLinksResponse>(links)).links.length).toBeGreaterThan(0)
    expect((await h.app.fetch(json('POST', '/api/dev/reset', {}))).status).toBe(200)
    expect((await h.app.fetch(json('POST', '/api/dev/sim/clock', { now: '2026-11-28T10:00:00Z' }))).status).toBe(200)
    // The dev page: served by Vite on its own port, proxied without forwarding headers.
    const devPage = json('GET', '/api/dev/outbox', undefined, { host: 'localhost:5173', origin: 'http://localhost:5173' })
    expect((await h.app.fetch(devPage, LOCAL_ENV)).status).toBe(200)
    expect(h.demoCalls).toEqual(['reset'])
    expect(reached).toEqual(['/api/dev/sim/clock'])
  })

  it('a loopback request with a foreign Host or a foreign Origin is refused, with a body that names nothing', async () => {
    const { h } = withSim()
    const rebound = await h.app.fetch(json('GET', '/api/dev/links', undefined, { host: 'attacker.example:8787' }), LOCAL_ENV)
    expect(rebound.status).toBe(403)
    expect(JSON.stringify(await rebound.json())).not.toContain('/c/')
    expect((await h.app.fetch(json('POST', '/api/dev/reset', {}, { host: 'localhost:8787', origin: 'https://attacker.example' }), LOCAL_ENV)).status).toBe(403)
    expect(h.demoCalls).toEqual([])
  })
})

describe('over a real loopback socket (access-2, storage-4)', () => {
  const cleanup: (() => Promise<unknown> | unknown)[] = []
  afterEach(async () => {
    for (const step of cleanup.splice(0).reverse()) await step()
  })

  function get(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers, agent: false }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString() }))
      })
      req.on('error', reject)
      req.end()
    })
  }

  it('the guest links go to a client that names this machine, not to one that arrives under another name', async () => {
    const h = createHarness()
    // The env comes from the real socket here, so the harness does not fill in a local one.
    const server = serve({ fetch: (request, env) => h.app.fetch(request, env), port: 0, hostname: '127.0.0.1' })
    await new Promise<void>((resolve) => server.once('listening', () => resolve()))
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const { port } = server.address() as AddressInfo

    const own = await get(port, '/api/dev/links', { host: `127.0.0.1:${port}` })
    expect(own.status).toBe(200)
    expect(own.text).toContain('/c/')

    const foreign = await get(port, '/api/dev/links', { host: `attacker.example:${port}` })
    expect(foreign.status).toBe(403)
    expect(foreign.text).not.toContain('/c/')

    const tunnel = await get(port, '/api/dev/links', { host: `127.0.0.1:${port}`, 'x-forwarded-proto': 'https' })
    expect(tunnel.status).toBe(403)
  })
})

describe('rate-limit keys of client addresses (access-5)', () => {
  it('keeps an IPv4 address and reduces an IPv6 address to its /64', () => {
    expect(addressKey('203.0.113.7')).toBe('203.0.113.7')
    expect(addressKey('::ffff:203.0.113.7')).toBe('203.0.113.7')
    expect(addressKey('2001:db8:aa:bb:1:2:3:4')).toBe('2001:db8:aa:bb::/64')
    expect(addressKey('2001:db8:aa:bb::1')).toBe('2001:db8:aa:bb::/64')
    expect(addressKey('2001:DB8:00AA:0bb:ffff:ffff:ffff:ffff')).toBe('2001:db8:aa:bb::/64')
    expect(addressKey('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(addressKey('::1')).toBe('0:0:0:0::/64')
    expect(addressKey('fe80::1%en0')).toBe('fe80:0:0:0::/64')
    expect(addressKey('2001:db8:aa:bc::1')).not.toBe(addressKey('2001:db8:aa:bb::1'))
    expect(addressKey('not-an-address')).toBe('not-an-address')
  })

  it('gives every address of one /64 the same key, behind the tunnel and on a direct socket', () => {
    const viaTunnel = (address: string) => clientAddress(env('127.0.0.1'), new Headers({ 'cf-connecting-ip': address }))
    expect(viaTunnel('2001:db8:1:2::1')).toBe(viaTunnel('2001:db8:1:2:dead:beef:0:9'))
    expect(viaTunnel('2001:db8:1:3::1')).not.toBe(viaTunnel('2001:db8:1:2::1'))
    expect(clientAddress(env('2001:db8:1:2::77'), new Headers({ 'x-forwarded-for': '198.51.100.1' }))).toBe('2001:db8:1:2::/64')
    expect(clientAddress(env('127.0.0.1'), new Headers({ 'x-forwarded-for': '198.51.100.1, 10.0.0.1' }))).toBe('198.51.100.1')
    expect(clientAddress(env('127.0.0.1'), new Headers())).toBe('127.0.0.1')
    expect(clientAddress({}, new Headers())).toBe('unknown')
  })
})
