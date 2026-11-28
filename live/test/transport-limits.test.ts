import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage } from 'node:http'
import test from 'node:test'
import WebSocket from 'ws'
import { upgradeClientAddress } from '../../src/server/http/client-address.ts'
import { guardUpgrades } from '../../src/server/http/upgrade-guard.ts'
import { silentLogger, type LiveInspectionService } from '../src/types.ts'
import { attachLiveWebSocket } from '../src/ws.ts'

const origin = 'http://localhost'

test('a hello opens the media budget on the same authenticated socket', { timeout: 5000 }, async () => {
  const server = createServer()
  const budgetKeys: string[] = []
  const relay = guardUpgrades(server, {
    paths: ['/live/ws'],
    logger: silentLogger,
    rateLimiter: {
      take(key) {
        budgetKeys.push(key)
        return { ok: true }
      },
    },
  })
  let receivedHello = false
  let receivedAudio = 0
  const service: LiveInspectionService = {
    create() { throw new Error('unused') },
    end: async () => {},
    attach(token, socket) {
      assert.equal(token, 'local-session')
      socket.onMessage(message => {
        if (message instanceof Uint8Array) {
          receivedAudio = message.byteLength
          socket.close(1000)
        } else if (message.type === 'hello') {
          receivedHello = true
        }
      })
      return true
    },
  }
  const wss = attachLiveWebSocket(relay, service, { allowedOrigins: [origin] })
  assert.equal(wss.options.maxPayload, 2048)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const ws = new WebSocket('ws://127.0.0.1:' + address.port + '/live/ws', { origin })
  try {
    await once(ws, 'open')
    const closed = once(ws, 'close')
    ws.send(JSON.stringify({
      type: 'hello',
      sessionToken: 'local-session',
      consent: { recording: false },
      capabilities: { microphone: true, camera: false },
    }))
    ws.send(Buffer.alloc(6400))
    const [code] = await closed
    assert.equal(code, 1000)
    assert.equal(receivedHello, true)
    assert.equal(receivedAudio, 6400)
    assert.deepEqual(budgetKeys, ['upgrade:127.0.0.1'])
  } finally {
    ws.terminate()
    wss.close()
    server.close()
  }
})

test('a smaller configured payload ceiling also limits the initial receiver', () => {
  const server = createServer()
  const service: LiveInspectionService = {
    create() { throw new Error('unused') },
    attach: () => false,
    end: async () => {},
  }
  const options = { allowedOrigins: [origin], maxPayloadBytes: 512 }
  const wss = attachLiveWebSocket(server, service, options)
  try {
    assert.equal(wss.options.maxPayload, 512)
    for (const size of [0, -1, 0x80000000, Number.NaN, 1.5]) {
      assert.throws(() => attachLiveWebSocket(server, service, { ...options, maxPayloadBytes: size }), RangeError)
    }
  } finally {
    wss.close()
  }
})

test('upgrade and pending-session budgets use the trusted peer and the same IPv6 prefix', () => {
  const request = (peer: string, forwarded: string) => ({
    socket: { remoteAddress: peer },
    headers: { 'cf-connecting-ip': forwarded },
  }) as unknown as IncomingMessage
  assert.equal(upgradeClientAddress(request('198.51.100.8', '203.0.113.2')), '198.51.100.8')
  assert.equal(upgradeClientAddress(request('127.0.0.1', '2001:db8:1:2::3')), upgradeClientAddress(request('2001:db8:1:2::8', '')))
})
