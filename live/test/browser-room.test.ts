import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTask } from 'node:timers/promises'

// Exercise the same plain ES modules as the guest browser with a local SDK double.
const { joinGuestRoom } = await import(new URL('../client/room.js', import.meta.url).href)
const { createVonageJoiner } = await import(new URL('../../src/adapters/vonage-video/browser/vonage-joiner.js', import.meta.url).href)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { resolve, promise }
}

function fixture(t: TestContext) {
  const mic = deferred<{ id: string } | null>()
  const connected = deferred<void>()
  const connecting = deferred<void>()
  const controller = new AbortController()
  const published: { audioSource: unknown; publishAudio: boolean }[] = []
  const track = { id: 'synthetic-microphone' }
  let disconnected = 0
  let micEnabled = true
  const fakeSession = {
    on() {},
    connect(_token: string, done: () => void) { connecting.resolve(); void connected.promise.then(done) },
    publish(_publisher: unknown, done: () => void) { done() },
    disconnect() { disconnected++ },
  }
  const sdk = {
    initSession: () => fakeSession,
    initPublisher(_element: unknown, options: typeof published[number]) {
      published.push(options)
      return { publishAudio() {} }
    },
  }
  for (const [key, value] of Object.entries({
    window: { OT: sdk }, document: { body: { append() {} }, createElement: () => ({ remove() {} }) },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true })
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key) })
  }
  const joining = joinGuestRoom({ applicationId: 'app', sessionId: 'room', token: 'fixture' }, {
    signal: controller.signal, microphoneTrack: mic.promise, micEnabled: () => micEnabled, videoTrack: () => null,
    onError: (err: Error) => assert.fail(err.message),
  }, () => createVonageJoiner())
  return { mic, track, published, joining, connected, connecting, controller,
    mute: () => { micEnabled = false }, disconnected: () => disconnected }
}

test('a guest joins before granting microphone access, then publishes the granted track using the current mute choice', async t => {
  const f = fixture(t)
  f.connected.resolve()
  assert.ok(await f.joining)
  assert.equal(f.published.length, 0)
  f.mute()
  f.mic.resolve(f.track)
  await nextTask()
  assert.equal(f.published.length, 1)
  assert.equal(f.published[0]!.audioSource, f.track)
  assert.equal(f.published[0]!.publishAudio, false)
})

test('an already approved open microphone is published with audio enabled when the room connects', async t => {
  const f = fixture(t)
  f.mic.resolve(f.track)
  f.connected.resolve()
  assert.ok(await f.joining)
  await nextTask()
  assert.equal(f.published.length, 1)
  assert.equal(f.published[0]!.audioSource, f.track)
  assert.equal(f.published[0]!.publishAudio, true)
})

test('denying microphone access keeps the playback room active without creating a publisher', async t => {
  const f = fixture(t)
  f.mic.resolve(null)
  f.connected.resolve()
  assert.ok(await f.joining)
  await nextTask()
  assert.equal(f.published.length, 0)
  assert.equal(f.disconnected(), 0)
})

test('hanging up before the microphone grant prevents late audio publication', async t => {
  const f = fixture(t)
  f.connected.resolve()
  assert.ok(await f.joining)
  f.controller.abort()
  f.mic.resolve(f.track)
  await nextTask()
  assert.equal(f.disconnected(), 1)
  assert.equal(f.published.length, 0)
})

test('a server fallback during SDK connection closes the obsolete room before it publishes any track', async t => {
  const f = fixture(t)
  f.mic.resolve(f.track)
  await f.connecting.promise
  f.controller.abort()
  f.connected.resolve()
  assert.equal(await f.joining, null)
  assert.equal(f.disconnected(), 1)
  assert.equal(f.published.length, 0)
})
