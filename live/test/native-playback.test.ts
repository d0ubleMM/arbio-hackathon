import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { FakeRoom } from '../dev/fake-room.ts'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import type { OpenConversation } from '../src/brain/conversation.ts'
import { FakeSocket, makeManager, sleep } from './helpers.ts'

async function start(t: TestContext, room?: FakeRoom) {
  const calls: Parameters<OpenConversation>[1][] = []
  const { manager, sink } = makeManager({ room, openConversation: (_brief, cb) => {
    calls.push(cb)
    queueMicrotask(cb.ready)
    return { audio() {}, frame() {}, endAudio() {}, event() {}, close() {} }
  } })
  t.after(() => manager.close())
  const { sessionToken } = await manager.create(drippingTapBrief())
  const connect = async () => {
    const socket = new FakeSocket()
    manager.attach(sessionToken, socket)
    socket.deliver({ type: 'hello', sessionToken, consent: { recording: false, geminiLive: true },
      capabilities: { microphone: true, camera: true } })
    await socket.waitFor('state', m => m.state.phase === 'listening')
    return socket
  }
  const socket = await connect()
  return { calls, socket, sink, connect }
}

const finish = { tool: 'finish', reason: 'complete', summary: ['Indicator is green.'] }

test('direct native goodbye stays in speaking phase until its PCM duration has played', async t => {
  const { calls: [provider], socket, sink } = await start(t)
  provider!.audio(new Uint8Array(24_000 * 2 / 5)) // 200 ms
  provider!.turnComplete?.()
  assert.equal((await socket.waitFor('state', m => m.state.phase === 'speaking')).state.phase, 'speaking')
  const closing = provider!.tool(finish)
  await sleep(30)
  assert.equal(sink.results.length, 0)
  assert.equal((await sink.done).endReason, 'complete')
  await closing
})

test('a final sound packet arriving just after the finish tool drains even without a turnComplete', async t => {
  const { calls: [provider], socket, sink } = await start(t)
  const closing = provider!.tool(finish)
  await sleep(15)
  provider!.audio(new Uint8Array(4800))
  assert.ok(socket.sent.some(m => m instanceof Uint8Array))
  assert.equal(sink.results.length, 0)
  await closing
  assert.equal((await sink.done).endReason, 'complete')
})

test('an explicit guest hang-up flushes native audio immediately', async t => {
  const { calls: [provider], socket, sink } = await start(t)
  provider!.audio(new Uint8Array(48_000))
  socket.deliver({ type: 'end' })
  const kinds = socket.json().map(m => m.type)
  assert.ok(kinds.indexOf('audio_flush') >= 0 && kinds.indexOf('audio_flush') < kinds.indexOf('ended'))
  assert.equal((await sink.done).endReason, 'guest_ended')
})

test('native room goodbye waits for connector drain, including the last partial audio frame', async t => {
  const room = new FakeRoom()
  const { calls: [provider], sink } = await start(t, room)
  const bridge = room.audio!
  let release!: () => void
  let drained = false
  bridge.whenPlayed = () => { drained = true; return new Promise(resolve => { release = resolve }) }
  provider!.audio(new Uint8Array(2400))
  provider!.turnComplete?.()
  const closing = provider!.tool(finish)
  assert.ok(bridge.writtenBytes() > 0 && drained)
  await sleep(100)
  assert.equal(bridge.clears, 0)
  assert.equal(sink.results.length, 0)
  release()
  await closing
  assert.equal((await sink.done).endReason, 'complete')
})

test('interrupt clears native audio and a disconnected provider cannot finish the resumed call', async t => {
  const room = new FakeRoom()
  const { calls, socket, sink, connect } = await start(t, room)
  const first = calls[0]!
  first.audio(new Uint8Array(9600))
  first.interrupt()
  assert.ok(room.audio!.clears > 0)
  assert.ok(socket.json().some(m => m.type === 'audio_flush'))
  assert.equal(socket.json().filter(m => m.type === 'state').at(-1)?.state.phase, 'listening')
  first.audio(new Uint8Array(9600))
  const finishing = first.tool(finish)
  socket.close()
  const resumed = await connect()
  await finishing
  assert.equal(sink.results.length, 0)
  const before = room.audio!.writtenBytes()
  first.audio(new Uint8Array(960))
  assert.equal(room.audio!.writtenBytes(), before)
  resumed.deliver({ type: 'end' })
  assert.equal((await sink.done).endReason, 'guest_ended')
})

test('native PCM stops before it can schedule too far ahead on the guest device', async t => {
  const { calls: [provider], socket, sink } = await start(t)
  const audio = new Uint8Array(24_000 * 2 * 8)
  provider!.audio(audio)
  provider!.audio(audio)
  assert.equal(socket.sent.filter(m => m instanceof Uint8Array).length, 1)
  assert.equal((await sink.done).endReason, 'error')
})
