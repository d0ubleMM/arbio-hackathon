import { randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { connect, type AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { createRateLimiter } from '@server/security'
import { recordingLogger, testClock } from '@server/security/test-support'
import { attachRoomAudioWebSocket } from '../../../live/src/room-socket.ts'
import { attachLiveWebSocket } from '../../../live/src/ws.ts'
import { guardUpgrades } from './upgrade-guard'

/**
 * The upgrade guard in front of the real listeners of the live package, on a real http.Server on an ephemeral
 * port. Requests are written to a raw socket, because the targets in question are ones no client library sends.
 */

const ORIGIN = 'https://public.example'
const cleanup: (() => Promise<unknown> | unknown)[] = []
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step()
})

interface Rig {
  server: Server
  port: number
  logger: ReturnType<typeof recordingLogger>
  /** Upgrade requests that reached a listener behind the guard, by request target. */
  relayed: string[]
}

async function rig(options: { capacity?: number; listeners?: 'live' | 'throwing' | 'none' } = {}): Promise<Rig> {
  const server = createServer((_req, res) => res.writeHead(200, { 'content-type': 'text/plain' }).end('served'))
  const logger = recordingLogger()
  const relayed: string[] = []
  const relay = guardUpgrades(server, {
    paths: ['/live/ws', '/live/room-audio'],
    rateLimiter: createRateLimiter({ capacity: options.capacity ?? 10_000, refillPerSecond: 0, clock: testClock() }),
    logger,
  })
  const listeners = options.listeners ?? 'live'
  if (listeners !== 'none') relay.on('upgrade', (req) => void relayed.push(req.url ?? ''))
  if (listeners === 'live') {
    // The service is never reached in these tests: no socket gets as far as a hello.
    const service = { create: async () => Promise.reject(new Error('unused')), attach: () => undefined, end: async () => undefined }
    const sockets = attachLiveWebSocket(relay, service, { path: '/live/ws', allowedOrigins: [ORIGIN], helloTimeoutMs: 200 })
    const audio = attachRoomAudioWebSocket(relay, { verifyAudioUpgrade: () => false, acceptAudioSocket: () => undefined }, { path: '/live/room-audio' })
    cleanup.push(() => {
      for (const client of sockets.clients) client.terminate()
      sockets.close()
      audio.close()
    })
  }
  if (listeners === 'throwing') {
    relay.on('upgrade', () => {
      throw new TypeError('a listener that fails')
    })
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(async () => {
    server.closeAllConnections()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })
  const address = server.address() as AddressInfo
  return { server, port: address.port, logger, relayed }
}

interface Outcome {
  /** The status line of the answer, or null if nothing came back. */
  reply: string | null
  /** Whether the server closed the connection within the wait. */
  closed: boolean
}

function upgrade(port: number, target: string, headers: Record<string, string> = {}, waitMs = 600): Promise<Outcome> {
  return new Promise((resolve) => {
    const outcome: Outcome = { reply: null, closed: false }
    const socket = connect(port, '127.0.0.1', () => {
      const lines = [
        `GET ${target} HTTP/1.1`,
        'Host: x',
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}`,
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        '',
        '',
      ]
      socket.write(lines.join('\r\n'))
    })
    const timer = setTimeout(() => {
      socket.destroy()
      resolve(outcome)
    }, waitMs)
    socket.on('data', (data) => {
      outcome.reply ??= data.toString().split('\r\n')[0] ?? null
    })
    socket.on('error', () => undefined)
    socket.on('close', () => {
      outcome.closed = true
      clearTimeout(timer)
      resolve(outcome)
    })
  })
}

async function served(port: number): Promise<string> {
  const response = await fetch(`http://127.0.0.1:${port}/`)
  return response.text()
}

const openConnections = (server: Server): Promise<number> =>
  new Promise((resolve, reject) => server.getConnections((error, count) => (error === null ? resolve(count) : reject(error))))

describe('live-voice-1: an upgrade request whose target is not a path', () => {
  for (const target of ['//a:b/live/ws', '//[', 'http://[/live/ws', '/\\a:b/live/ws']) {
    it(`is answered 400 and closed before any listener sees it, and the server keeps serving: ${target}`, async () => {
      const { port, relayed, logger } = await rig()
      const outcome = await upgrade(port, target)
      expect(outcome).toEqual({ reply: 'HTTP/1.1 400 Bad Request', closed: true })
      expect(relayed).toEqual([])
      expect(logger.calls).toContainEqual({ level: 'warn', message: 'http.upgrade_refused', fields: { reason: 'malformed_target' } })
      expect(await served(port)).toBe('served')
    })
  }

  it('catches what a listener throws: the socket is closed, the error is named in the log, the server keeps serving', async () => {
    const { port, logger } = await rig({ listeners: 'throwing' })
    const outcome = await upgrade(port, '/live/ws')
    expect(outcome).toEqual({ reply: null, closed: true })
    expect(logger.calls).toContainEqual({ level: 'error', message: 'http.upgrade_failed', fields: { error: 'TypeError' } })
    expect(await served(port)).toBe('served')
  })

  it('still hands the live paths to their owners: origin check, handshake and the signed audio check answer as before', async () => {
    const { port, relayed } = await rig()
    expect((await upgrade(port, '/live/ws', { Origin: 'https://elsewhere.example' })).reply).toBe('HTTP/1.1 403 Forbidden')
    expect((await upgrade(port, '/live/ws?lang=de', { Origin: ORIGIN })).reply).toBe('HTTP/1.1 101 Switching Protocols')
    expect((await upgrade(port, '/live/room-audio')).reply).toBe('HTTP/1.1 401 Unauthorized')
    expect(relayed).toEqual(['/live/ws', '/live/ws?lang=de', '/live/room-audio'])
  })
})

describe('access-10 and live-voice-6: upgrade requests to a path nobody owns', () => {
  it('are answered 404 and closed, also for a path that only starts like a live path', async () => {
    const { port, relayed } = await rig()
    for (const target of ['/anything/else', '/live/ws/', '/live/wsx', '/live/../live/ws', '/', '/api/staff/stream']) {
      expect(await upgrade(port, target)).toEqual({ reply: 'HTTP/1.1 404 Not Found', closed: true })
    }
    expect(relayed).toEqual([])
  })

  it('leave no socket open on the server after 200 clients', async () => {
    const { port, server } = await rig()
    const outcomes = await Promise.all(Array.from({ length: 200 }, () => upgrade(port, '/nobody/home', {}, 3000)))
    expect(outcomes.filter((outcome) => outcome.closed).length).toBe(200)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(await openConnections(server)).toBe(0)
  })

  it('closes a request for an allowed path too when no owner listens for it', async () => {
    const { port } = await rig({ listeners: 'none' })
    expect(await upgrade(port, '/live/ws')).toEqual({ reply: 'HTTP/1.1 404 Not Found', closed: true })
  })
})

describe('access-10: upgrade requests are limited per client address', () => {
  it('refuses with 429 once the address has used its budget, before the owner of the path is asked', async () => {
    // One upgrade costs 10: three fit into 30.
    const { port, relayed, logger } = await rig({ capacity: 30 })
    const statuses: (string | null)[] = []
    for (let attempt = 0; attempt < 5; attempt += 1) statuses.push((await upgrade(port, '/live/ws', { Origin: 'https://elsewhere.example' })).reply)
    expect(statuses).toEqual([
      'HTTP/1.1 403 Forbidden',
      'HTTP/1.1 403 Forbidden',
      'HTTP/1.1 403 Forbidden',
      'HTTP/1.1 429 Too Many Requests',
      'HTTP/1.1 429 Too Many Requests',
    ])
    expect(relayed).toHaveLength(3)
    expect(logger.calls).toContainEqual({ level: 'warn', message: 'http.upgrade_refused', fields: { reason: 'rate_limited' } })
    // Requests through the tunnel are told apart by the address the tunnel reports; one IPv6 /64 is one client.
    expect((await upgrade(port, '/live/ws', { 'cf-connecting-ip': '203.0.113.9' })).reply).toBe('HTTP/1.1 403 Forbidden')
    for (let attempt = 0; attempt < 3; attempt += 1) await upgrade(port, '/live/ws', { 'cf-connecting-ip': `2001:db8:1:2::${attempt + 1}` })
    expect((await upgrade(port, '/live/ws', { 'cf-connecting-ip': '2001:db8:1:2:ffff::9' })).reply).toBe('HTTP/1.1 429 Too Many Requests')
  })

  it('does not charge for requests it refuses itself', async () => {
    const { port } = await rig({ capacity: 10 })
    for (let attempt = 0; attempt < 5; attempt += 1) await upgrade(port, '/nobody/home')
    expect((await upgrade(port, '/live/ws', { Origin: 'https://elsewhere.example' })).reply).toBe('HTTP/1.1 403 Forbidden')
  })
})
