import { randomBytes } from 'node:crypto'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { connect } from 'node:net'
import { WebSocket } from 'ws'
import { attachLiveWebSocket, requestPath } from '../src/ws.ts'
import { attachRoomAudioWebSocket } from '../src/room-socket.ts'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import { makeManager, sleep } from './helpers.ts'

async function serve(t: { after(fn: () => unknown): void }, opts: { maxUnattachedPerAddress?: number } = {}) {
  const { manager } = makeManager()
  const http: Server = createServer((_q, s) => s.writeHead(200).end('ok'))
  const wss = attachLiveWebSocket(http, manager, { path: '/live/ws', allowedOrigins: ['http://good.test'], helloTimeoutMs: 2000, ...opts })
  const roomWss = attachRoomAudioWebSocket(http, { verifyAudioUpgrade: () => false, acceptAudioSocket: () => {} }, { path: '/live/room-audio' })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()))
  const a = http.address()
  const port = typeof a === 'object' && a ? a.port : 0
  t.after(async () => {
    await manager.close()
    for (const c of [...wss.clients, ...roomWss.clients]) c.terminate()
    http.closeAllConnections()
    await Promise.race([new Promise<void>((r) => http.close(() => r())), sleep(500)])
  })
  return { manager, port, wss }
}

/** Sends a raw upgrade request with any target and returns what the server answered (or '' when it closed). */
function rawUpgrade(port: number, target: string): Promise<string> {
  return new Promise((resolve) => {
    const s = connect(port, '127.0.0.1', () => {
      s.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nOrigin: http://good.test\r\n\r\n`)
    })
    let got = ''
    s.on('data', (d) => (got += d.toString()))
    s.on('close', () => resolve(got.split('\r\n')[0] ?? ''))
    s.on('error', () => resolve(got.split('\r\n')[0] ?? ''))
    setTimeout(() => {
      s.destroy()
      resolve(got.split('\r\n')[0] ?? '')
    }, 600)
  })
}

test('requestPath never throws and cuts query and fragment', () => {
  assert.equal(requestPath('/live/ws?x=1'), '/live/ws')
  assert.equal(requestPath('/live/ws#a'), '/live/ws')
  assert.equal(requestPath('//a:b/live/ws'), '//a:b/live/ws')
  assert.equal(requestPath('http://[/live/ws'), 'http://[/live/ws')
  assert.equal(requestPath(undefined), '')
})

test('a backlogged guest socket closes before another response can be queued', async t => {
  const { manager, port, wss } = await serve(t)
  const { sessionToken } = await manager.create(drippingTapBrief())
  const device = new WebSocket(`ws://127.0.0.1:${port}/live/ws`, { origin: 'http://good.test' })
  await new Promise(resolve => device.once('open', resolve))
  const transport = [...wss.clients][0]!
  Object.defineProperty(transport, 'bufferedAmount', { get: () => 1024 * 1024 })
  const closed = new Promise<number>(resolve => device.once('close', resolve))
  device.send(JSON.stringify({ type: 'hello', sessionToken, consent: { recording: false },
    capabilities: { microphone: true, camera: true } }))
  assert.equal(await closed, 1006)
})

test('malformed upgrade targets do not end the process; the live socket still works', async (t) => {
  const { port } = await serve(t)
  for (const target of ['//a:b/live/ws', '//[', 'http://[/live/ws', '/\\a:b/live/ws', '//a:b/live/room-audio', 'http://[/live/room-audio']) await rawUpgrade(port, target)
  // still serving plain HTTP and the real socket
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), 'ok')
  assert.match(await rawUpgrade(port, '/live/ws'), /101 Switching Protocols/)
})

test('before a hello: a big text frame or binary data closes the socket unread', async (t) => {
  const { port } = await serve(t)
  const big = new WebSocket(`ws://127.0.0.1:${port}/live/ws`, { origin: 'http://good.test' })
  await new Promise((r) => big.once('open', r))
  big.send(JSON.stringify({ type: 'hello', sessionToken: 'x'.repeat(4000) }))
  const code = await new Promise<number>((r) => big.once('close', (c) => r(c)))
  assert.equal(code, 1009)
  const bin = new WebSocket(`ws://127.0.0.1:${port}/live/ws`, { origin: 'http://good.test' })
  await new Promise((r) => bin.once('open', r))
  bin.send(new Uint8Array(100))
  assert.equal(await new Promise<number>((r) => bin.once('close', (c) => r(c))), 4400)
})

test('a hello with an unknown token is cut off at once', async (t) => {
  const { port } = await serve(t)
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live/ws`, { origin: 'http://good.test' })
  await new Promise((r) => ws.once('open', r))
  const t0 = Date.now()
  ws.send(JSON.stringify({ type: 'hello', sessionToken: 'not-a-token', consent: { recording: false }, capabilities: { camera: true, microphone: true } }))
  await new Promise((r) => ws.once('close', r))
  assert.ok(Date.now() - t0 < 1000)
})

test('sockets without a hello are capped per client address', async (t) => {
  const { port } = await serve(t, { maxUnattachedPerAddress: 3 })
  const open: WebSocket[] = []
  t.after(() => open.forEach((w) => w.terminate()))
  for (let i = 0; i < 3; i++) {
    const w = new WebSocket(`ws://127.0.0.1:${port}/live/ws`, { origin: 'http://good.test' })
    await new Promise((r) => w.once('open', r))
    open.push(w)
  }
  assert.match(await rawUpgrade(port, '/live/ws'), /429/)
  open[0]!.terminate()
  await sleep(50)
  assert.match(await rawUpgrade(port, '/live/ws'), /101/)
})

test('a valid hello still attaches (limits only apply before it)', async (t) => {
  const { manager, port } = await serve(t)
  const { sessionToken } = await manager.create(drippingTapBrief('de'))
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live/ws`, { origin: 'http://good.test' })
  const got: string[] = []
  ws.on('message', (d, bin) => !bin && got.push(JSON.parse(String(d)).type))
  await new Promise((r) => ws.once('open', r))
  ws.send(JSON.stringify({ type: 'hello', sessionToken, consent: { recording: false }, capabilities: { camera: true, microphone: true } }))
  for (let i = 0; i < 40 && !got.includes('audio_format'); i++) await sleep(25)
  assert.ok(got.includes('audio_format'))
  ws.terminate()
})
