import { test } from 'node:test'
import assert from 'node:assert/strict'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import { FakeRoom, FakeRoomAudio } from '../dev/fake-room.ts'
import { Resampler } from '../src/audio.ts'
import { FakeSocket, TINY_JPEG_B64, hello, makeManager, sleep, testConfig } from './helpers.ts'
import type { VoiceOut, VoiceOutStream } from '../src/types.ts'

/** A voice that produces 100 ms of a quiet tone per sentence at once (rates as given). */
function toneVoice(sampleRate: number, supportedRates?: number[]): VoiceOut & { rates: number[] } {
  const rates: number[] = []
  return {
    name: 'tone',
    sampleRate,
    ...(supportedRates ? { supportedRates } : {}),
    rates,
    speak(_text, opts, onAudio): VoiceOutStream {
      const rate = opts.sampleRate ?? sampleRate
      rates.push(rate)
      const a = new Int16Array(rate / 10).fill(500)
      onAudio(new Uint8Array(a.buffer))
      return { done: Promise.resolve(), cancel() {} }
    },
  }
}

async function start(opts: { room: FakeRoom; teamRequest?: string; recording?: boolean; voiceOut?: VoiceOut; config?: ReturnType<typeof testConfig> }) {
  const { manager, sink, logger } = makeManager({ room: opts.room, voiceOut: opts.voiceOut ?? toneVoice(16000, [16000, 24000]), config: opts.config ?? testConfig({ roomConnectTimeoutMs: 500 }) })
  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('de'), {
    requestsTeamAudio: opts.teamRequest ? (text) => text === opts.teamRequest : undefined,
  })
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, opts.recording ?? true))
  return { manager, sink, sock, sessionToken, sessionId, logger }
}

/** Replace whenPlayed on every bridge the room hands out, before the session uses it. */
function holdPlayback(room: FakeRoom, whenPlayed: () => Promise<void>): void {
  const orig = room.connectAudio.bind(room)
  room.connectAudio = async (input) => {
    const a = (await orig(input)) as FakeRoomAudio
    a.whenPlayed = whenPlayed
    return a
  }
}

const binaryCount = (sock: FakeSocket) => sock.sent.filter((m) => m instanceof Uint8Array).length

test('room: token after hello, room_ready, voice through the room, guest heard through the room', async (t) => {
  const room = new FakeRoom()
  const { manager, sink, sock } = await start({ room })
  t.after(() => manager.close())

  const msg = await sock.waitFor('room')
  assert.equal(msg.applicationId, 'fake-app')
  assert.match(msg.token, /^fake-guest-token/)
  assert.deepEqual(room.tokens.map((x) => x.role), ['guest'], 'never a staff token for the guest')
  assert.ok(sink.events.some((e) => e.type === 'room_ready' && e.roomId === 'room-1'))

  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))
  await sleep(30)
  assert.ok(room.audio!.writtenBytes() > 0, 'the assistant speaks into the room')
  assert.equal(binaryCount(sock), 0, 'no assistant audio over the device socket')

  // Device audio over the socket is ignored while the room carries audio.
  sock.deliver(new Uint8Array(3200).fill(80))
  room.audio!.guestSpeaks()
  await sock.waitFor('caption', (m) => m.speaker === 'guest' && m.final === true && /Wasserhahn/.test(m.text))
  await sock.waitFor('state', (m) => m.state.cameraRequested)
})

test('room: a voice without 16 kHz is resampled, one with it is asked for 16 kHz', async (t) => {
  const v24 = toneVoice(24000)
  const room = new FakeRoom()
  const a = await start({ room, voiceOut: v24 })
  t.after(() => a.manager.close())
  await a.sock.waitFor('caption', (m) => m.speaker === 'assistant')
  await sleep(30)
  assert.deepEqual(v24.rates.slice(0, 1), [24000])
  // 100 ms at 24 kHz -> about 1600 samples at 16 kHz
  const first = room.audio!.written[0]!
  assert.ok(Math.abs(first.byteLength / 2 - 1600) <= 2, `got ${first.byteLength / 2} samples`)

  const v = toneVoice(24000, [16000, 24000])
  const room2 = new FakeRoom()
  const b = await start({ room: room2, voiceOut: v })
  t.after(() => b.manager.close())
  await b.sock.waitFor('caption', (m) => m.speaker === 'assistant')
  assert.equal(v.rates[0], 16000)
})

test('room: whenPlayed holds the next step until the sentence was heard', async (t) => {
  const room = new FakeRoom()
  let release: () => void = () => {}
  const gate = new Promise<void>((r) => (release = r))
  holdPlayback(room, () => gate)
  const { manager, sock } = await start({ room })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  await sleep(60)
  const states = sock.json().filter((m) => m.type === 'state')
  assert.equal(states.at(-1)!.state.phase, 'speaking', 'still speaking while the room has not played the sentence')
  release()
  await sock.waitFor('state', (m) => m.state.phase !== 'speaking')
})

test('room: barge-in clears what the bridge still holds', async (t) => {
  const room = new FakeRoom()
  holdPlayback(room, () => new Promise(() => {})) // never finishes on its own
  const { manager, sock } = await start({ room })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  await sleep(20)
  room.audio!.guestSpeaks(300, 100)
  await sock.waitFor('audio_flush')
  assert.ok(room.audio!.clears >= 1)
})

test('room: a colleague joins, the assistant only listens; leaves, it carries on', async (t) => {
  const room = new FakeRoom()
  const teamRequest = 'Ich möchte jetzt mit einem Mitarbeiter sprechen.'
  const { manager, sink, sock } = await start({ room, teamRequest })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))
  await sleep(20)

  room.addStaff()
  await sock.waitFor('colleague', (m) => m.present)
  assert.ok(sink.events.some((e) => e.type === 'colleague_changed' && e.present))
  const assistantBefore = sock.json().filter((m) => m.type === 'caption' && m.speaker === 'assistant').length

  sock.deliver({type:'text', text:teamRequest})
  assert.ok(!sock.json().some(m=>m.type==='ended'))

  room.audio!.guestSpeaks()
  await sock.waitFor('caption', (m) => m.speaker === 'guest' && m.final === true)
  await sleep(150)
  assert.equal(sock.json().filter((m) => m.type === 'caption' && m.speaker === 'assistant').length, assistantBefore, 'silent while the colleague is there')

  room.removeStaff()
  await sock.waitFor('colleague', (m) => !m.present)
  assert.ok(sink.events.some((e) => e.type === 'colleague_changed' && !e.present))
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /wieder da/.test(m.text))
})

test('room: a colleague already there holds back the opening until they leave', async (t) => {
  const room = new FakeRoom({ connectDelayMs: 40 })
  const { manager, sock } = await start({ room })
  t.after(() => manager.close())
  await sock.waitFor('room')
  room.addStaff()
  await sock.waitFor('colleague', (m) => m.present)
  await sleep(150)
  assert.equal(sock.json().filter((m) => m.type === 'caption' && m.speaker === 'assistant').length, 0)
  room.removeStaff()
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))
})

test('room: recording only with consent, stopped at the end, in the result', async (t) => {
  const room = new FakeRoom()
  const a = await start({ room, recording: true, config: testConfig({ roomConnectTimeoutMs: 500, recordRoom: true }) })
  t.after(() => a.manager.close())
  await a.sock.waitFor('caption', (m) => m.speaker === 'assistant')
  a.sock.deliver({ type: 'camera', on: true })
  a.sock.deliver({ type: 'frame', ts: 1, width: 640, height: 480, jpegBase64: TINY_JPEG_B64 })
  await a.sock.waitFor('recording', (m) => m.active && /Aufzeichnung/.test(m.label ?? ''))
  assert.ok(room.calls.includes('startRecording'))
  await a.manager.end(a.sessionId, 'complete')
  const r = await a.sink.done
  assert.deepEqual(r.roomRecording, { recordingId: 'rec-room-1', durationSeconds: 42 })
  assert.ok(room.calls.includes('stopRecording'))
  assert.ok(room.calls.includes('close'))

  const room2 = new FakeRoom()
  const b = await start({ room: room2, recording: false, config: testConfig({ roomConnectTimeoutMs: 500, recordRoom: true }) })
  t.after(() => b.manager.close())
  await b.sock.waitFor('caption', (m) => m.speaker === 'assistant')
  b.sock.deliver({ type: 'camera', on: true })
  await sleep(80)
  assert.ok(!room2.calls.includes('startRecording'), 'no consent, no recording')
  await b.manager.end(b.sessionId, 'complete')
  const r2 = await b.sink.done
  assert.equal(r2.roomRecording, undefined)
})

test('room: create fails -> direct connection, everything as before', async (t) => {
  const room = new FakeRoom({ failCreate: true })
  const { manager, sock } = await start({ room })
  t.after(() => manager.close())
  await sock.waitFor('error', (m) => m.code === 'room_unavailable')
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))
  await sleep(30)
  assert.ok(binaryCount(sock) > 0, 'assistant audio goes over the socket again')
  assert.equal(sock.json().filter((m) => m.type === 'room').length, 0)
})

test('room: the guest never publishes -> fallback after the connect timeout', async (t) => {
  const room = new FakeRoom({ connectDelayMs: 2_000 })
  const { manager, sock } = await start({ room, config: testConfig({ roomConnectTimeoutMs: 120 }) })
  t.after(() => manager.close())
  await sock.waitFor('room')
  await sock.waitFor('error', (m) => m.code === 'room_unavailable')
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))
})

test('room: the audio bridge drops and is connected again', async (t) => {
  const room = new FakeRoom()
  const { manager, sock } = await start({ room })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  room.dropAudio()
  await sleep(40)
  assert.equal(room.calls.filter((c) => c === 'connectAudio').length, 2)
  room.audio!.guestSpeaks()
  await sock.waitFor('caption', (m) => m.speaker === 'guest' && m.final === true)
})

test('room: resume sends a fresh guest token', async (t) => {
  const room = new FakeRoom()
  const { manager, sock, sessionToken } = await start({ room })
  t.after(() => manager.close())
  await sock.waitFor('room')
  sock.close(1006)
  const sock2 = new FakeSocket()
  manager.attach(sessionToken, sock2.asContract())
  sock2.deliver(hello(sessionToken))
  const again = await sock2.waitFor('room')
  assert.notEqual(again.token, (await sock.waitFor('room')).token)
})

test('without a room nothing changes: no room message, audio over the socket', async (t) => {
  const { manager, sink } = makeManager({ voiceOut: toneVoice(24000) })
  t.after(() => manager.close())
  const { sessionToken } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken))
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  await sleep(30)
  assert.equal(sock.json().filter((m) => m.type === 'room' || m.type === 'colleague').length, 0)
  assert.ok(binaryCount(sock) > 0)
  assert.ok(!sink.events.some((e) => e.type === 'room_ready'))
})

test('resampler keeps the phase across chunks', () => {
  const rs = new Resampler(24000, 16000)
  let total = 0
  for (let i = 0; i < 10; i++) total += rs.process(new Uint8Array(new Int16Array(240).fill(1000).buffer)).byteLength / 2
  // 2400 input samples -> about 1600 output samples, whatever the chunking
  assert.ok(Math.abs(total - 1600) <= 2, `got ${total}`)
  const out = new Int16Array(rs.process(new Uint8Array(new Int16Array(240).fill(1000).buffer)).buffer)
  assert.ok(out.every((v) => v === 1000))
})

test('capture: the room is not recorded unless recordRoom is switched on', async (t) => {
  const room = new FakeRoom()
  const { manager, sock } = await start({ room, recording: true })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  sock.deliver({ type: 'camera', on: true })
  await sleep(80)
  assert.ok(!room.calls.includes('startRecording'))
})

test('capture: camera off stops the archive at once, not only at the end', async (t) => {
  const room = new FakeRoom()
  const { manager, sock, sink, sessionId } = await start({ room, recording: true, config: testConfig({ roomConnectTimeoutMs: 500, recordRoom: true }) })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  sock.deliver({ type: 'camera', on: true })
  await sock.waitFor('recording', (m) => m.active)
  assert.equal(manager.status(sessionId)?.recording, true)
  sock.deliver({ type: 'camera', on: false })
  await sock.waitFor('recording', (m) => !m.active)
  await sleep(30)
  assert.ok(room.calls.includes('stopRecording'), 'stopped while the call goes on')
  assert.equal(manager.status(sessionId)?.recording, false)
  // Camera on again: one archive per session, no second recording.
  sock.deliver({ type: 'camera', on: true })
  await sleep(60)
  assert.equal(room.calls.filter((c) => c === 'startRecording').length, 1)
  await manager.end(sessionId, 'complete')
  const r = await sink.done
  assert.deepEqual(r.roomRecording, { recordingId: 'rec-room-1', durationSeconds: 42 })
  assert.equal(room.calls.filter((c) => c === 'stopRecording').length, 1)
})

test('capture: nothing is captured before consent (no archive, no still, no clip)', async (t) => {
  const room = new FakeRoom()
  const { manager, sock, sink, sessionId, logger } = await start({ room, recording: false, config: testConfig({ roomConnectTimeoutMs: 500, recordRoom: true }) })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))
  sock.deliver({ type: 'text', text: 'Der Wasserhahn im Bad tropft.' })
  await sock.waitFor('state', (m) => m.state.cameraRequested)
  sock.deliver({ type: 'camera', on: true })
  let ts = 1
  const frames = setInterval(() => sock.deliver({ type: 'frame', ts: ts++, width: 640, height: 480, jpegBase64: TINY_JPEG_B64 }), 100)
  t.after(() => clearInterval(frames))
  await sleep(1200)
  assert.ok(logger.lines.some((l) => /not taken|not started/.test(l.msg) && l.meta?.reason === 'no recording consent'), 'the brain tried and was refused')
  assert.ok(!room.calls.includes('startRecording'), 'no archive')
  assert.equal(sock.json().filter((m) => m.type === 'capture').length, 0, 'no capture request to the device')
  assert.ok(!sock.json().some((m) => m.type === 'recording' && m.active), 'indicator never on')
  await manager.end(sessionId, 'complete')
  const r = await sink.done
  assert.equal(r.stills.length + r.clips.length, 0)
  assert.equal(r.roomRecording, undefined)
})

test('capture: consent withdrawn on reconnect stops the archive', async (t) => {
  const room = new FakeRoom()
  const { manager, sock, sessionToken, sessionId } = await start({ room, recording: true, config: testConfig({ roomConnectTimeoutMs: 500, recordRoom: true }) })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  sock.deliver({ type: 'camera', on: true })
  await sock.waitFor('recording', (m) => m.active)
  sock.close(1006)
  const sock2 = new FakeSocket()
  manager.attach(sessionToken, sock2.asContract())
  sock2.deliver(hello(sessionToken, false))
  await sleep(60)
  assert.ok(room.calls.includes('stopRecording'))
  assert.equal(manager.status(sessionId)?.recording, false)
})

/** A room whose stopRecording fails the first `fail` times. */
function flakyStopRoom(fail: number): FakeRoom {
  const room = new FakeRoom()
  const real = room.stopRecording.bind(room)
  let n = 0
  room.stopRecording = async (id: string) => {
    room.calls.push('stopAttempt')
    if (n++ < fail) throw new Error('provider refused the stop')
    return real(id)
  }
  return room
}

test('capture: a failed archive stop keeps the indicator on, is retried, then the indicator goes off', async (t) => {
  const room = flakyStopRoom(1)
  const { manager, sock, sessionId, logger } = await start({ room, recording: true, config: testConfig({ roomConnectTimeoutMs: 500, recordRoom: true, stopRetryBaseMs: 80 }) })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  sock.deliver({ type: 'camera', on: true })
  await sock.waitFor('recording', (m) => m.active)
  sock.deliver({ type: 'camera', on: false })
  await sock.waitFor('recording', (m) => m.active && /beendet/.test(m.label ?? ''))
  await sleep(40) // first attempt failed, retry pending
  assert.equal(manager.status(sessionId)?.recording, true, 'still counts as recording until confirmed')
  assert.ok(!sock.json().some((m) => m.type === 'recording' && !m.active), 'indicator never went off early')
  await sock.waitFor('recording', (m) => !m.active, 2000)
  assert.equal(manager.status(sessionId)?.recording, false)
  assert.equal(room.calls.filter((c) => c === 'stopAttempt').length, 2)
  assert.ok(logger.lines.some((l) => l.msg === 'stopping the room recording failed'))
})

test('capture: an archive stop that never confirms keeps recording=true and logs an error', async (t) => {
  const room = flakyStopRoom(99)
  const { manager, sock, sessionId, logger } = await start({ room, recording: true, config: testConfig({ roomConnectTimeoutMs: 500, recordRoom: true, stopRetryBaseMs: 5 }) })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  sock.deliver({ type: 'camera', on: true })
  await sock.waitFor('recording', (m) => m.active)
  sock.deliver({ type: 'camera', on: false })
  await sleep(400) // 6 attempts with 5, 10, 20, 40, 80 ms between
  assert.equal(room.calls.filter((c) => c === 'stopAttempt').length, 6)
  assert.equal(manager.status(sessionId)?.recording, true)
  assert.ok(logger.lines.some((l) => l.level === 'error' && /not confirmed/.test(l.msg)))
  assert.ok(!sock.json().some((m) => m.type === 'recording' && !m.active))
})

test('capture: a failed stop at the end of the call is retried, not skipped', async (t) => {
  const room = flakyStopRoom(1)
  const { manager, sock, sink, sessionId } = await start({ room, recording: true, config: testConfig({ roomConnectTimeoutMs: 500, recordRoom: true, stopRetryBaseMs: 20 }) })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  sock.deliver({ type: 'camera', on: true })
  await sock.waitFor('recording', (m) => m.active)
  await manager.end(sessionId, 'complete')
  const r = await sink.done
  assert.equal(room.calls.filter((c) => c === 'stopAttempt').length, 2)
  assert.deepEqual(r.roomRecording, { recordingId: 'rec-room-1', durationSeconds: 42 })
})

test('capture: the indicator shows "starting" before the provider answers', async (t) => {
  const room = new FakeRoom()
  const real = room.startRecording.bind(room)
  let release: () => void = () => {}
  room.startRecording = async (id: string) => {
    await new Promise<void>((r) => (release = r))
    return real(id)
  }
  const { manager, sock, sessionId } = await start({ room, recording: true, config: testConfig({ roomConnectTimeoutMs: 500, recordRoom: true }) })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  sock.deliver({ type: 'camera', on: true })
  await sock.waitFor('recording', (m) => m.active && /startet/.test(m.label ?? ''))
  assert.equal(manager.status(sessionId)?.recording, true, 'marked while the provider has not answered')
  release()
  await sock.waitFor('recording', (m) => m.active && /Aufzeichnung/.test(m.label ?? ''))
})

test('capture: an uncertain acknowledged start keeps the indicator on while its provider stop is pending', async (t) => {
  const room = new FakeRoom()
  let authorizeStop!: () => void
  const waiting = new Promise<void>((r) => { authorizeStop = r })
  room.startRecording = async () => ({ recordingId: 'private-start-intent', stopPending: true })
  room.stopRecording = async () => { await waiting; return { recordingId: 'confirmed-provider-archive', durationSeconds: 2 } }
  const { manager, sock, sessionId } = await start({ room, recording: true, config: testConfig({ roomConnectTimeoutMs: 500, recordRoom: true }) })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  sock.deliver({ type: 'camera', on: true })
  await sock.waitFor('recording', (m) => m.active && /beendet/.test(m.label ?? ''))
  assert.equal(manager.status(sessionId)?.recording, true)
  authorizeStop()
  await sock.waitFor('recording', (m) => !m.active)
  assert.equal(manager.status(sessionId)?.recording, false)
})

test('capture: a failed archive start switches the indicator off again and logs an error', async (t) => {
  const room = new FakeRoom()
  room.startRecording = async () => {
    await sleep(30)
    throw new Error('provider refused the archive')
  }
  const { manager, sock, sessionId, logger } = await start({ room, recording: true, config: testConfig({ roomConnectTimeoutMs: 500, recordRoom: true }) })
  t.after(() => manager.close())
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  sock.deliver({ type: 'camera', on: true })
  await sock.waitFor('recording', (m) => m.active && /startet/.test(m.label ?? ''))
  await sock.waitFor('recording', (m) => !m.active, 1000)
  assert.equal(manager.status(sessionId)?.recording, false)
  assert.ok(logger.lines.some((l) => l.level === 'error' && l.msg === 'room recording did not start'))
})

test('room: the guest token lives as long as the session can run, not hours', async (t) => {
  const room = new FakeRoom()
  const ttls: number[] = []
  const real = room.token.bind(room)
  room.token = async (input) => {
    ttls.push(input.ttlSeconds)
    return real(input)
  }
  const { manager, sock } = await start({ room })
  t.after(() => manager.close())
  await sock.waitFor('room')
  const max = drippingTapBrief('de').limits.maxSeconds
  assert.ok(ttls[0]! <= max + 60 && ttls[0]! >= 60, `ttl ${ttls[0]} for a ${max} s session`)
})
