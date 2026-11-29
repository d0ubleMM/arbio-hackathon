import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { WebSocket } from 'ws'
import { createVonageVideoRoom, type VonageVideoRoom } from '../../src/adapters/vonage-video/index.ts'
import { attachRoomAudioWebSocket } from '../src/room-socket.ts'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import { FakeVonage, decodeJwt, frame16k } from './fake-vonage.ts'
import { FakeSocket, hello, makeManager, sleep, testConfig } from './helpers.ts'
import type { LiveRoomAudio } from '../src/types.ts'
import { createMockVoiceOut } from '../src/voice/mock.ts'

const PATH = '/live/room-audio'

async function setup(t: { after(fn: () => unknown): void }, extra: { reconnectGraceMs?: number } = {}) {
  const vonage = new FakeVonage()
  await vonage.start()
  const http: Server = createServer((_q, s) => s.writeHead(404).end())
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', () => r()))
  const a = http.address()
  const port = typeof a === 'object' && a ? a.port : 0
  const archiveDir = await mkdtemp(join(tmpdir(), 'arbio-room-archive-'))
  const room = createVonageVideoRoom({
    archiveState: { directory: archiveDir, enabled: true },
    applicationId: vonage.applicationId,
    privateKey: vonage.privateKey,
    audioWsUrl: `ws://127.0.0.1:${port}${PATH}`,
    videoHost: vonage.base,
    pollMs: 40,
    socketWaitMs: 2000,
    reconnectGraceMs: extra.reconnectGraceMs ?? 300,
  })
  attachRoomAudioWebSocket(http, room, { path: PATH })
  t.after(async () => {
    await room.closeAll()
    await rm(archiveDir, { recursive: true, force: true })
    await vonage.stop()
    http.closeAllConnections()
    await new Promise<void>((r) => http.close(() => r()))
  })
  return { vonage, room, port }
}

/** Create a room, let the guest publish microphone and camera, connect the bridge. */
async function bridged(room: VonageVideoRoom, vonage: FakeVonage) {
  const { roomId } = await room.create({ caseRef: 'case-1' })
  const sid = vonage.lastSession
  const pending = room.connectAudio({ roomId, sampleRate: 16000 })
  await sleep(100)
  assert.equal(vonage.connectors.length, 0, 'waits for the guest stream')
  vonage.setStreams(sid, [
    { id: 'g-cam', name: 'camera', layoutClassList: ['guest'] },
    { id: 'g-audio', name: 'audio', layoutClassList: ['guest'] },
    { id: 's-1', name: 'Team', layoutClassList: ['staff'] },
  ])
  const audio = await pending
  return { roomId, sid, audio }
}

test('vonage room: routed session, JWT on every call, guest and staff tokens', async (t) => {
  const { vonage, room } = await setup(t)
  const { roomId } = await room.create({ caseRef: 'case-1' })
  assert.match(roomId, /^vr_/)
  assert.equal(vonage.badAuth, 0)
  const g = await room.token({ roomId, role: 'guest', ttlSeconds: 7200 })
  assert.equal(g.applicationId, vonage.applicationId)
  assert.equal(g.sessionId, vonage.lastSession)
  const c = decodeJwt(g.token)
  assert.equal(c.scope, 'session.connect')
  assert.equal(c.session_id, vonage.lastSession)
  assert.equal(c.role, 'publisher')
  assert.equal(c.connection_data, '{"role":"guest"}')
  assert.equal(c.initial_layout_class_list, 'guest')
  assert.equal(c.application_id, vonage.applicationId)
  assert.ok(typeof c.iat === 'number' && typeof c.exp === 'number' && typeof c.jti === 'string')
  assert.ok((c.exp as number) - (c.iat as number) <= 7200 + 5)
  const long = decodeJwt((await room.token({ roomId, role: 'staff', ttlSeconds: 7 * 86400 })).token)
  assert.ok((long.exp as number) - (long.iat as number) <= 86400, 'never longer than 24 hours')
  assert.equal(long.connection_data, '{"role":"staff"}')
  await assert.rejects(room.token({ roomId, role: 'admin' as 'staff', ttlSeconds: 60 }))
})

test('vonage room: bridge only the guest audio stream, signed socket, connected event', async (t) => {
  const { vonage, room } = await setup(t)
  const { audio, roomId } = await bridged(room, vonage)
  const call = vonage.connector
  assert.deepEqual(call.websocket.streams, ['g-audio'], 'no camera, no staff, no assistant')
  assert.equal(call.websocket.audioRate, 16000)
  assert.equal(call.websocket.bidirectional, true)
  assert.match(call.websocket.uri, /\/live\/room-audio$/)
  assert.equal(call.websocket.headers?.['X-Live-Room'], roomId)
  assert.match(call.websocket.headers?.['X-Live-Sig'] ?? '', /^[0-9a-f]{64}$/)
  assert.equal(decodeJwt(call.token).connection_data, '{"role":"assistant"}')
  assert.ok(audio)
})

test('vonage room: inbound frames reach onAudio, broken frames do not', async (t) => {
  const { vonage, room } = await setup(t)
  const { audio } = await bridged(room, vonage)
  const got: number[] = []
  audio.onAudio((pcm) => got.push(pcm.byteLength))
  for (let i = 0; i < 5; i++) vonage.connector.sendAudio(frame16k(true))
  vonage.connector.sendAudio(new Uint8Array(641)) // odd length
  await sleep(80)
  assert.deepEqual(got, [640, 640, 640, 640, 640])
})

test('vonage room: write is paced in 20 ms frames, whenPlayed after the last frame, tail padded', async (t) => {
  const { vonage, room } = await setup(t)
  const { audio } = await bridged(room, vonage)
  const started = Date.now()
  audio.write(new Uint8Array(32000 + 300)) // 1 s plus a short tail
  await audio.whenPlayed()
  const elapsed = Date.now() - started
  await sleep(50)
  const frames = vonage.connector.frames
  assert.equal(frames.length, 51)
  assert.ok(frames.every((f) => f.bytes === 640))
  assert.ok(elapsed >= 900 && elapsed < 1400, `whenPlayed after ${elapsed} ms`)
  const spread = frames.at(-1)!.at - frames[0]!.at
  assert.ok(spread >= 850, `frames spread over ${spread} ms, not sent in a burst`)
})

test('vonage room: clear drops the queue and sends CLEAR', async (t) => {
  const { vonage, room } = await setup(t)
  const { audio } = await bridged(room, vonage)
  audio.write(new Uint8Array(64000)) // 2 s
  const played = audio.whenPlayed()
  await sleep(200)
  audio.clear()
  await played
  await sleep(60) // frames sent just before the clear may still be on the wire
  const count = vonage.connector.frames.length
  await sleep(200)
  assert.ok(count < 30, `${count} frames before clear`)
  assert.equal(vonage.connector.frames.length, count, 'nothing after clear')
  assert.ok(vonage.connector.texts.some((x) => JSON.parse(x).action === 'CLEAR'))
})

test('vonage room: playback beyond the queue budget closes the bridge and releases its drain', async t => {
  const { vonage, room } = await setup(t)
  const { audio } = await bridged(room, vonage)
  const closed = new Promise<void>(resolve => audio.onClose(resolve))
  audio.write(new Uint8Array(3200))
  const playing = audio.whenPlayed()
  audio.write(new Uint8Array(31 * 16000 * 2))
  await Promise.all([closed, playing])
})

test('vonage room: forged, replayed or second sockets are refused before the upgrade', async (t) => {
  const { vonage, room, port } = await setup(t)
  await bridged(room, vonage)
  const h = vonage.connector.websocket.headers!
  const tryOpen = (headers: Record<string, string>) =>
    new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${PATH}`, { headers })
      ws.on('open', () => {
        ws.close()
        resolve(101)
      })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0))
      ws.on('error', () => resolve(-1))
    })
  assert.equal(await tryOpen({}), 401)
  assert.equal(await tryOpen({ ...h, 'X-Live-Sig': 'a'.repeat(64) }), 401, 'forged signature')
  assert.equal(await tryOpen({ ...h, 'X-Live-Exp': String(Number(h['X-Live-Exp']) + 1) }), 401, 'changed expiry')
  assert.equal(await tryOpen(h), 401, 'one socket per bridge')
})

test('vonage room: participants from the stream listing, roles from the layout class', async (t) => {
  const { vonage, room } = await setup(t)
  const { roomId } = await room.create({ caseRef: 'case-1' })
  const seen: { guests: number; staff: number }[] = []
  const off = room.onParticipants(roomId, (p) => seen.push(p))
  assert.deepEqual(seen[0], { guests: 0, staff: 0 }, 'called once at once')
  vonage.setStreams(vonage.lastSession, [{ id: 'g', name: 'audio', layoutClassList: ['guest'] }])
  await t.waitFor(() => assert.deepEqual(seen.at(-1), { guests: 1, staff: 0 }), { timeout: 3000 })
  vonage.setStreams(vonage.lastSession, [
    { id: 'g', name: 'audio', layoutClassList: ['guest'] },
    { id: 's', name: 'Lena', layoutClassList: ['staff'] },
    { id: 's-cam', name: 'camera', layoutClassList: ['staff'] },
    { id: 'a', name: '', layoutClassList: ['assistant'] },
  ])
  await t.waitFor(() => assert.deepEqual(seen.at(-1), { guests: 1, staff: 1 }), { timeout: 3000 })
  vonage.setStreams(vonage.lastSession, [{ id: 'g', name: 'audio', layoutClassList: ['guest'] }])
  await t.waitFor(() => assert.deepEqual(seen.at(-1), { guests: 1, staff: 0 }), { timeout: 3000 })
  off()
  assert.deepEqual(seen, [
    { guests: 0, staff: 0 },
    { guests: 1, staff: 0 },
    { guests: 1, staff: 1 },
    { guests: 1, staff: 0 },
  ])
})

test('vonage room: the guest republishes -> the bridge closes and connects to the new stream', async (t) => {
  const { vonage, room } = await setup(t)
  const { audio, roomId, sid } = await bridged(room, vonage)
  let closed = false
  audio.onClose(() => (closed = true))
  vonage.setStreams(sid, [{ id: 'g-audio-2', name: 'audio', layoutClassList: ['guest'] }])
  await sleep(150)
  assert.ok(closed)
  assert.ok(vonage.disconnects.includes('conn-1'), 'old connector disconnected')
  await room.connectAudio({ roomId, sampleRate: 16000 })
  assert.deepEqual(vonage.connector.websocket.streams, ['g-audio-2'])
})

test('vonage room: Vonage reconnects within the grace time -> no close; otherwise close', async (t) => {
  const { vonage, room } = await setup(t, { reconnectGraceMs: 300 })
  const { audio } = await bridged(room, vonage)
  let closed = 0
  audio.onClose(() => closed++)
  const got: number[] = []
  audio.onAudio((p) => got.push(p.byteLength))
  await vonage.connector.drop(true)
  await sleep(50)
  vonage.connector.sendAudio(frame16k(true))
  await sleep(400)
  assert.equal(closed, 0)
  assert.equal(got.length, 1, 'audio flows after the retry')
  await vonage.connector.drop(false)
  await sleep(450)
  assert.equal(closed, 1)
})

test('vonage room: recording start, stop, download when available', async (t) => {
  const { vonage, room } = await setup(t)
  const { roomId } = await room.create({ caseRef: 'case-1' })
  const { recordingId } = await room.startRecording(roomId)
  assert.equal(recordingId, 'arch-1')
  assert.deepEqual(await room.stopRecording(recordingId), { durationSeconds: 12 })
  assert.deepEqual(await room.stopRecording(recordingId), { durationSeconds: 12 }, 'a repeated stop (409) counts as stopped')
  assert.equal(await room.fetchRecording(recordingId), undefined, 'still processing')
  vonage.archives.get('arch-1')!.status = 'available'
  const file = await room.fetchRecording(recordingId)
  assert.equal(file?.mime, 'video/mp4')
  assert.equal(file?.bytes.byteLength, 6)
  vonage.archives.get('arch-1')!.status = 'failed'
  await assert.rejects(room.fetchRecording(recordingId))
})

test('vonage room: close disconnects the connector and ends the room', async (t) => {
  const { vonage, room } = await setup(t)
  const { roomId, audio } = await bridged(room, vonage)
  let closed = false
  audio.onClose(() => (closed = true))
  await room.close(roomId)
  await sleep(50)
  assert.ok(closed)
  assert.ok(vonage.disconnects.includes('conn-1'))
  await assert.rejects(room.token({ roomId, role: 'guest', ttlSeconds: 60 }))
})

test('live session over the Vonage adapter (fake Vonage): token, guest heard, assistant speaks into the room', async (t) => {
  const { vonage, room } = await setup(t)
  const { manager } = makeManager({ room, voiceOut: createMockVoiceOut({ msPerChar: 4 }), config: testConfig({ roomConnectTimeoutMs: 3000 }) })
  t.after(() => manager.close())
  const { sessionToken } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken))
  const msg = await sock.waitFor('room')
  assert.equal(decodeJwt(msg.token).connection_data, '{"role":"guest"}')
  vonage.setStreams(msg.sessionId, [{ id: 'g-audio', name: 'audio', layoutClassList: ['guest'] }])
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text), 4000)
  // The guest speaks through the room: 600 ms tone, 900 ms silence, in real time.
  for (let i = 0; i < 75; i++) {
    vonage.connector.sendAudio(frame16k(i < 30))
    await sleep(20)
  }
  await sock.waitFor('caption', (m) => m.speaker === 'guest' && m.final === true, 3000)
  assert.ok(vonage.connector.frames.length > 10, `assistant frames in the room: ${vonage.connector.frames.length}`)
  assert.ok(vonage.connector.frames.every((f) => f.bytes === 640))
  assert.equal(sock.sent.filter((m) => m instanceof Uint8Array).length, 0, 'no audio over the device socket')
})

test('live session: the Vonage connector never comes -> fallback to the device socket', async (t) => {
  const { vonage, room } = await setup(t)
  const { manager } = makeManager({ room, config: testConfig({ roomConnectTimeoutMs: 300 }) })
  t.after(() => manager.close())
  const { sessionToken } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken))
  await sock.waitFor('room')
  // the guest never publishes
  await sock.waitFor('error', (m) => m.code === 'room_unavailable', 2000)
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))
  assert.equal(vonage.connectors.length, 0)
})

export type { LiveRoomAudio }

test('vonage room: a lost archive start response recovers the provider ID and stops the matching session archive', async (t) => {
  const { vonage, room } = await setup(t)
  const { roomId } = await room.create({ caseRef: 'synthetic-case' })
  vonage.loseArchiveStartAck = true
  const result = await room.startRecording(roomId)
  assert.equal(result.stopPending, true)
  const stopped = await room.stopRecording(result.recordingId)
  assert.equal(stopped.recordingId, 'arch-1')
  assert.equal(vonage.archives.size, 1)
  assert.equal(vonage.archives.get('arch-1')?.status, 'stopped')
})

test('vonage room: close stops a still running archive and cuts every connection', async (t) => {
  const { vonage, room } = await setup(t)
  const { roomId } = await room.create({ caseRef: 'case-1' })
  const sid = vonage.lastSession
  await room.startRecording(roomId)
  vonage.connections.set(sid, ['guest-conn', 'staff-conn'])
  await room.close(roomId)
  assert.equal(vonage.archives.get('arch-1')!.status, 'stopped')
  assert.ok(vonage.disconnects.includes('guest-conn') && vonage.disconnects.includes('staff-conn'))
})
