import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { setImmediate as nextTask } from 'node:timers/promises'

// Exercise the same plain ES modules as the guest browser with a local SDK double.
const { joinGuestRoom } = await import(new URL('../client/room.js', import.meta.url).href)
const { createVonageJoiner } = await import(new URL('../../src/adapters/vonage-video/browser/vonage-joiner.js', import.meta.url).href)

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { resolve, reject, promise }
}

function fixture(t: TestContext, options: { deferSdk?: boolean; staff?: boolean } = {}) {
  const mic = deferred<{ id: string } | null>()
  const connected = deferred<void>()
  const connecting = deferred<void>()
  const loading = deferred<void>()
  const controller = new AbortController()
  const listeners = new Map<string, (event: unknown) => void>()
  const nodes = new Set<unknown>()
  let script: { onload(): void } | undefined
  let sessions = 0
  let connects = 0
  const failures: { established: boolean; error: string }[] = []
  const published: { audioSource: unknown; publishAudio: boolean }[] = []
  const track = { id: 'synthetic-microphone' }
  let disconnected = 0
  let micEnabled = true
  const fakeSession = {
    on(event: string, fn: (event: unknown) => void) { listeners.set(event, fn) },
    off(event: string) { listeners.delete(event) },
    connect(_token: string, done: (err?: Error) => void) {
      connects++
      connecting.resolve()
      void connected.promise.then(() => done(), err => done(err))
    },
    publish(_publisher: unknown, done: () => void) { done() },
    disconnect() { disconnected++ },
  }
  const sdk = {
    initSession: () => { sessions++; return fakeSession },
    initPublisher(_element: unknown, options: typeof published[number]) {
      published.push(options)
      return { publishAudio() {} }
    },
  }
  const browser = { OT: options.deferSdk ? undefined : sdk }
  for (const [key, value] of Object.entries({
    window: browser,
    document: {
      body: { append(el: unknown) { nodes.add(el) } },
      head: { append(el: { onload(): void }) { script = el; loading.resolve() } },
      createElement: () => ({ remove() { nodes.delete(this) } }),
    },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { value, configurable: true })
    t.after(() => { if (original) Object.defineProperty(globalThis, key, original); else Reflect.deleteProperty(globalThis, key) })
  }
  const creds = { applicationId: 'app', sessionId: 'room', token: 'fixture' }
  const joining = options.staff ? createVonageJoiner().join(creds, { micTrack: track }) : joinGuestRoom(creds, {
    signal: controller.signal, microphoneTrack: mic.promise, micEnabled: () => micEnabled, videoTrack: () => null,
    onError: (err: Error, established: boolean) => failures.push({ established, error: err.message }),
  }, () => createVonageJoiner())
  return { mic, track, published, joining, connected, connecting, controller,
    mute: () => { micEnabled = false }, disconnected: () => disconnected,
    loading, listeners, nodes, failures, sessions: () => sessions, connects: () => connects,
    finishSdk: () => { browser.OT = sdk; script!.onload() } }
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

test('hang-up before the SDK loads settles immediately and never sends credentials after loading finishes', { timeout: 1500 }, async t => {
  const f = fixture(t, { deferSdk: true })
  await f.loading.promise
  f.controller.abort()
  assert.equal(await f.joining, null)
  f.finishSdk()
  await nextTask()
  assert.equal(f.sessions(), 0)
  assert.equal(f.connects(), 0)
  assert.equal(f.nodes.size, 0)
})

test('fallback releases a pending SDK connection even when its callback never arrives', { timeout: 1500 }, async t => {
  const f = fixture(t)
  f.mic.resolve(f.track)
  await f.connecting.promise
  assert.equal(f.nodes.size, 2)
  assert.ok(f.listeners.size > 0)
  f.controller.abort()
  assert.equal(f.disconnected(), 1)
  assert.equal(f.nodes.size, 0)
  assert.equal(f.listeners.size, 0)
  assert.equal(await f.joining, null)
  assert.equal(f.published.length, 0)
})

test('a late successful SDK handshake is disconnected again without reattaching the room', async t => {
  const f = fixture(t)
  await f.connecting.promise
  f.controller.abort()
  assert.equal(await f.joining, null)
  f.connected.resolve()
  await nextTask()
  assert.equal(f.disconnected(), 2)
  assert.equal(f.published.length, 0)
  assert.equal(f.nodes.size, 0)
})

test('SDK connection errors release session resources and propagate to the caller', async t => {
  const f = fixture(t)
  await f.connecting.promise
  f.connected.reject(new Error('connection refused'))
  await assert.rejects(f.joining, /connection refused/)
  assert.equal(f.disconnected(), 1)
  assert.equal(f.listeners.size, 0)
  assert.equal(f.nodes.size, 0)
})

test('staff callers without a signal can still publish their initial microphone and leave', async t => {
  const f = fixture(t, { staff: true })
  f.connected.resolve()
  const room = await f.joining
  assert.equal(f.published.length, 1)
  assert.equal(f.published[0]!.audioSource, f.track)
  room.leave()
  assert.equal(f.disconnected(), 1)
  assert.equal(f.listeners.size, 0)
  assert.equal(f.nodes.size, 0)
})

test('a browser-only SDK disconnect after joining reports a terminal call error', async t => {
  const f = fixture(t)
  f.connected.resolve()
  assert.ok(await f.joining)
  f.listeners.get('sessionDisconnected')!({ reason: 'networkDisconnected' })
  assert.deepEqual(f.failures, [{ established: true, error: 'room disconnected: networkDisconnected' }])
  assert.equal(f.disconnected(), 1)
  assert.equal(f.nodes.size, 0)
  f.controller.abort()
  assert.equal(f.disconnected(), 1)
})

test('a browser-only SDK disconnect during the handshake remains an initial join failure', async t => {
  const f = fixture(t)
  await f.connecting.promise
  f.listeners.get('sessionDisconnected')!({ reason: 'networkDisconnected' })
  await assert.rejects(f.joining)
  assert.deepEqual(f.failures, [{ established: false, error: 'room disconnected: networkDisconnected' }])
  assert.equal(f.nodes.size, 0)
})
