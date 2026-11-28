import test from 'node:test'
import assert from 'node:assert/strict'
import { cameraChange } from '../client/media.js'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import { FakeSocket, hello, makeManager, sleep, testConfig, TINY_JPEG_B64 } from './helpers.ts'

const secondJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 10, 20, 30, 0xff, 0xd9]).toString('base64')
const frame = (jpegBase64: string, sceneChanged: boolean) => ({ type: 'frame' as const, jpegBase64, sceneChanged, ts: Date.now(), width: 320, height: 240 })

test('a relevant new view interrupts a long greeting already buffered on the guest device', async t => {
  let cancelled = false
  const { manager } = makeManager({
    brainFactory: () => ({ name: 'speaking-inspector', async decide(event, ctx) {
      if (event.kind === 'start') return [{ tool: 'say', text: 'Welcome to the inspection.' }]
      return ctx.frame && (event.kind === 'observe' || event.kind === 'camera') ? [{ tool: 'say', text: 'Now the light is red.' }] : []
    } }),
    voiceOut: { name: 'incomplete-greeting', sampleRate: 24000, speak(text, _opts, send) {
      send(Uint8Array.of(10, 30))
      if (!text.startsWith('Welcome')) return { done: Promise.resolve(), cancel() {} }
      let finish!: () => void
      const done = new Promise<void>(resolve => { finish = resolve })
      return { done, cancel() { cancelled = true; finish() } }
    } },
  })
  t.after(() => manager.close())
  const {sessionToken} = await manager.create(drippingTapBrief('en'))
  const socket = new FakeSocket()
  manager.attach(sessionToken, socket)
  socket.deliver(hello(sessionToken, false))
  await socket.waitFor('caption', m => m.text.startsWith('Welcome'))
  socket.deliver({type: 'camera', on: true})
  socket.deliver(frame(secondJpeg, true))
  await socket.waitFor('caption', m => m.text === 'Now the light is red.')
  assert.equal(cancelled, true)
  const emitted = socket.json()
  const flush = emitted.findIndex(m => m.type === 'audio_flush')
  assert.ok(flush >= 0 && flush < emitted.findIndex(m => m.type === 'caption' && m.text.startsWith('Now')))
})

test('revoked case or booking access stops the connected camera, rejects resume and blocks a pending first connection', async t => {
  const { manager, sink } = makeManager()
  t.after(() => manager.close())
  let active = true
  const current = await manager.create(drippingTapBrief('en'), {active: () => active})
  const pending = await manager.create(drippingTapBrief('en'), {active: () => active})
  const socket = new FakeSocket()
  assert.equal(manager.attach(current.sessionToken, socket), true)
  socket.deliver(hello(current.sessionToken, false))
  socket.deliver({type:'camera', on:true})
  active = false
  socket.deliver(frame(secondJpeg, true))
  assert.equal((await socket.waitFor('ended')).reason, 'timeout')
  assert.equal(manager.attach(current.sessionToken, new FakeSocket()), false)
  assert.equal(manager.attach(pending.sessionToken, new FakeSocket()), false)
  assert.equal(sink.media.length, 0)
})

test('the camera sample catches a changed object while ignoring sensor noise', () => {
  const initial = new Uint8ClampedArray(16 * 12 * 4).fill(100)
  const noise = initial.map(n => n + 2)
  assert.equal(cameraChange(null, initial, 16).changed, true)
  assert.equal(cameraChange(initial, noise, 16).changed, false)
  for (let i = 0; i < noise.length / 4; i += 4) noise[i] = 240
  assert.equal(cameraChange(initial, noise, 16).changed, true)
})

test('a small coloured LED produces a bounded detail crop while exposure and isolated sensor spikes do not', () => {
  const width = 96, height = 72
  const before = new Uint8ClampedArray(width * height * 4).fill(100)
  const exposed = before.map(byte => byte + 30)
  assert.equal(cameraChange(before, exposed, width).changed, false)
  for (const offset of [51, 191, 2103]) exposed.set([220, 15, 10, 255], offset * 4)
  assert.equal(cameraChange(before, exposed, width).changed, false)
  const led = before.slice()
  for (const offset of [25*width+40, 25*width+41, 26*width+40, 26*width+41]) {
    before.set([20,40,230,255], offset*4)
    led.set([240,35,20,255], offset*4)
  }
  const { changed, box } = cameraChange(before, led, width)
  assert.equal(changed, true)
  assert.ok(box && box.x <= 40/width && box.x + box.w >= 41/width && box.w * box.h < .03)
  assert.equal(cameraChange(led, led, width).changed, false)
})

test('a silent change after the initial watch window yields spoken audio with no recording consent', async t => {
  const previous: (string | undefined)[] = []
  const voiceOut = { name: 'test-pcm', sampleRate: 24000 as const, speak(_text: string, _opts: unknown, send: (pcm: Uint8Array) => void) {
    send(Uint8Array.of(1, 2)); return { cancel() {}, done: Promise.resolve() }
  } }
  const { manager, sink } = makeManager({ config: testConfig({ watchWindowMs: 30 }), voiceOut,
    brainFactory: () => ({ name: 'visual-test', async decide(event, ctx) {
      if (event.kind !== 'observe') return []
      previous.push(ctx.previousImage)
      return [{ tool: 'say', text: ctx.frame?.jpegBase64 === secondJpeg ? 'The light is red.' : 'The light is blue.' }]
    } }) })
  t.after(() => manager.close())
  const { sessionToken } = await manager.create(drippingTapBrief('en'))
  const socket = new FakeSocket()
  manager.attach(sessionToken, socket)
  socket.deliver(hello(sessionToken, false))
  socket.deliver(frame(TINY_JPEG_B64, true))
  await sleep(20)
  assert.equal(previous.length, 0)
  socket.deliver({ type: 'camera', on: true })
  await sleep(30)
  socket.deliver(frame(TINY_JPEG_B64, true))
  await socket.waitFor('caption', c => c.text.includes('blue'))
  await sleep(50)
  socket.deliver(frame(TINY_JPEG_B64, false))
  await sleep(20)
  assert.equal(previous.length, 1)
  socket.deliver(frame(secondJpeg, true))
  await socket.waitFor('caption', c => c.text.includes('red'))
  assert.deepEqual(previous, [undefined, TINY_JPEG_B64])
  assert.equal(socket.sent.filter(entry => entry instanceof Uint8Array).length, 2)
  assert.equal(sink.media.length, 0)
})

test('frame heartbeats cannot trigger repeated speech about an unchanged indicator', async t => {
  let views = 0
  const { manager } = makeManager({ config: testConfig({ watchWindowMs: 1_000, tickMs: 20, observeEveryMs: 20 }),
    brainFactory: () => ({ name:'talks-on-every-look', async decide(event, ctx) {
      if (!ctx.frame || (event.kind !== 'observe' && event.kind !== 'camera')) return []
      views++
      return [{ tool:'say', text:'The indicator is green.' }]
    } }) })
  t.after(() => manager.close())
  const {sessionToken} = await manager.create(drippingTapBrief('en'))
  const socket = new FakeSocket()
  manager.attach(sessionToken, socket)
  socket.deliver(hello(sessionToken, false))
  socket.deliver({type:'camera', on:true})
  socket.deliver(frame(TINY_JPEG_B64, true))
  await socket.waitFor('caption', m => m.text.includes('green'))
  for (const jpeg of [secondJpeg,TINY_JPEG_B64,secondJpeg]) {
    await sleep(80)
    socket.deliver(frame(jpeg, false)) // The JPEG bytes can vary with sensor and compression noise.
  }
  await sleep(80)
  assert.equal(views, 1)
})

for (const interrupt of ['camera', 'guest'] as const) {
  test('a pending visual reply is discarded when interrupted by ' + interrupt, async t => {
    let began!: () => void, release!: () => void
    const started = new Promise<void>(resolve => { began = resolve })
    const waiting = new Promise<void>(resolve => { release = resolve })
    let signal: AbortSignal | undefined
    const { manager } = makeManager({ brainFactory: () => ({ name: 'slow-visual', async decide(event, _ctx, abort) {
      if (event.kind !== 'observe') return []
      signal = abort; began(); await waiting
      return [{ tool: 'say', text: 'Obsolete visual reply.' }]
    } }) })
    t.after(() => manager.close())
    const { sessionToken } = await manager.create(drippingTapBrief('en'))
    const socket = new FakeSocket()
    manager.attach(sessionToken, socket)
    socket.deliver(hello(sessionToken, false))
    socket.deliver({ type: 'camera', on: true })
    await sleep(30)
    socket.deliver(frame(TINY_JPEG_B64, true))
    await started
    socket.deliver(interrupt === 'camera' ? { type: 'camera', on: false } : { type: 'text', text: 'I fixed it.' })
    assert.equal(signal?.aborted, true)
    release()
    await sleep(30)
    assert.equal(socket.json().some(m => m.type === 'caption' && m.text === 'Obsolete visual reply.'), false)
  })
}
