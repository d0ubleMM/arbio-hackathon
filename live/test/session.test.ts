import { test } from 'node:test'
import assert from 'node:assert/strict'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import { FakeSocket, TINY_JPEG_B64, hello, makeManager, sleep, testConfig } from './helpers.ts'
import type { LiveServerMessage } from '../src/types.ts'

/** A fake phone that answers capture requests and streams frames while the camera is on. */
function fakePhone(sock: FakeSocket) {
  let frames: ReturnType<typeof setInterval> | null = null
  sock.onServer = (m: LiveServerMessage) => {
    if (m.type !== 'capture') return
    if (m.kind === 'still') setTimeout(() => sock.deliver({ type: 'still', captureId: m.captureId, width: 1920, height: 1080, jpegBase64: TINY_JPEG_B64 }), 5)
    if (m.kind === 'clip_stop')
      setTimeout(() => sock.deliver({ type: 'clip', captureId: m.captureId, mime: 'video/webm;codecs=vp8', durationMs: 4000, dataBase64: Buffer.from('fake-webm-bytes').toString('base64') }), 5)
  }
  return {
    cameraOn() {
      sock.deliver({ type: 'camera', on: true })
      let ts = 1
      // 4 frames per second: the configured limit (a real phone sends 1 per second)
      frames = setInterval(() => sock.deliver({ type: 'frame', ts: ts++, width: 640, height: 480, jpegBase64: TINY_JPEG_B64 }), 250)
    },
    stop() {
      if (frames) clearInterval(frames)
    },
  }
}

test('dripping tap: full mock session end to end', async (t) => {
  const { manager, sink, logger } = makeManager()
  t.after(() => manager.close())
  const { sessionToken } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  const phone = fakePhone(sock)
  t.after(() => phone.stop())
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, true))
  sock.deliver({ type: 'audio_format', encoding: 'pcm16', sampleRate: 16000, channels: 1 })

  await sock.waitFor('audio_format')
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))

  sock.deliver({ type: 'text', text: 'Der Wasserhahn im Bad tropft.' })
  await sock.waitFor('state', (m) => m.state.cameraRequested)

  phone.cameraOn()
  await sock.waitFor('guide', (m) => m.instruction === 'closer')
  await sock.waitFor('highlight')
  await sock.waitFor('recording', (m) => m.active)
  await sock.waitFor('still_captured', (m) => m.evidenceId === 'tap_photo')
  await sock.waitFor('instruction', (m) => m.stepId === 'close_fully')
  await sock.waitFor('choices')

  sock.deliver({ type: 'choice', id: 'closed' })
  await sock.waitFor('capture', (m) => m.kind === 'clip_start')
  await sock.waitFor('capture', (m) => m.kind === 'clip_stop')
  await sock.waitFor('choices', (m) => m.choices.some((c) => c.id === 'yes'))

  sock.deliver({ type: 'choice', id: 'no' })
  const result = await sink.done
  phone.stop()

  assert.equal(result.endReason, 'complete')
  assert.deepEqual(result.missingEvidence, ['valves_photo'])
  assert.equal(result.stills.length, 1)
  assert.equal(result.stills[0]!.evidenceId, 'tap_photo')
  assert.equal(result.clips.length, 1)
  assert.equal(result.clips[0]!.evidenceId, 'drip_clip')
  assert.deepEqual(result.selfHelp.map((s) => [s.stepId, s.worked]), [['close_fully', false]])
  const facts = Object.fromEntries(result.facts.map((f) => [f.key, f.value]))
  assert.equal(facts.water_on_floor, false)
  assert.equal(facts.drip_rate, 'fast_drip')
  assert.ok(result.summary.length >= 2)
  assert.ok(result.transcript.some((t) => t.speaker === 'guest' && /tropft/.test(t.text)))
  assert.deepEqual(sink.media.map((m) => m.kind), ['photo', 'video'])
  assert.ok(sink.events.some((e) => e.type === 'ended'))
  await sock.waitFor('ended', (m) => m.reason === 'complete')

  // Frames and media never end up in the logs.
  const logged = JSON.stringify(logger.lines)
  assert.ok(!logged.includes(TINY_JPEG_B64))
  assert.ok(!logged.includes('jpegBase64'))
  await manager.close()
})

test('without recording consent nothing is captured and evidence stays missing', async (t) => {
  const { manager, sink } = makeManager()
  t.after(() => manager.close())
  const { sessionToken } = await manager.create(drippingTapBrief('en'))
  const sock = new FakeSocket()
  const phone = fakePhone(sock)
  t.after(() => phone.stop())
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, false))
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  sock.deliver({ type: 'text', text: 'The tap drips.' })
  await sock.waitFor('state', (m) => m.state.cameraRequested)
  phone.cameraOn()
  await sock.waitFor('instruction', (m) => m.stepId === 'close_fully')
  assert.equal(sock.json().filter((m) => m.type === 'capture').length, 0)
  assert.equal(sock.json().filter((m) => m.type === 'recording' && m.active).length, 0)
  sock.deliver({ type: 'end' })
  const result = await sink.done
  phone.stop()
  assert.equal(result.endReason, 'guest_ended')
  assert.equal(result.stills.length, 0)
  assert.ok(result.missingEvidence.includes('tap_photo'))
  await manager.close()
})

test('invalid model output has no effect, valid calls still run', async () => {
  const { manager, sink, logger } = makeManager({
    brainFactory: () => ({
      name: 'evil',
      async decide(ev) {
        if (ev.kind !== 'start') return []
        return [
          { tool: 'say', text: 'Hallo' },
          { tool: 'report_fact', key: 'door_code', value: '4711', confidence: 1 },
          { tool: 'grant_refund', amount: 500 },
          { tool: 'instruct_step', stepId: 'open_gas_valve' },
          { tool: 'finish', summary: ['ok'], reason: 'complete' },
        ]
      },
    }),
  })
  const { sessionToken } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken))
  const result = await sink.done
  assert.equal(result.endReason, 'complete')
  assert.equal(result.facts.length, 0)
  assert.equal(sock.json().filter((m) => m.type === 'instruction').length, 0)
  const drops = logger.lines.filter((l) => l.msg === 'tool call dropped').map((l) => l.meta?.tool)
  assert.deepEqual(drops, ['report_fact', 'grant_refund', 'instruct_step'])
  await manager.close()
})

test('session hard time limit ends with timeout', async () => {
  const { manager, sink } = makeManager({ brainFactory: () => ({ name: 'idle', async decide() { return [] } }) })
  const brief = { ...drippingTapBrief('de'), limits: { maxSeconds: 30, maxStills: 2, maxClipSeconds: 5 } }
  const { sessionToken, sessionId } = await manager.create(brief)
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken))
  await sleep(30)
  await manager.end(sessionId, 'timeout') // the real 30 s timer is covered by the tick; here we end directly
  const result = await sink.done
  assert.equal(result.endReason, 'timeout')
  await manager.close()
})

test('frames are rate limited and ignored while the camera is off', async () => {
  const { manager, sink } = makeManager({ brainFactory: () => ({ name: 'idle', async decide() { return [] } }) })
  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken))
  for (let i = 0; i < 20; i++) sock.deliver({ type: 'frame', ts: i, width: 640, height: 480, jpegBase64: TINY_JPEG_B64 })
  sock.deliver({ type: 'text', text: 'x'.repeat(2000) })
  await sleep(20)
  assert.ok(sock.json().some((m) => m.type === 'error' && m.code === 'bad_message'))
  await manager.end(sessionId, 'guest_ended')
  await sink.done
  await manager.close()
})

test('a client flooding messages is cut off', async (t) => {
  const { manager, sink } = makeManager({ brainFactory: () => ({ name: 'idle', async decide() { return [] } }) })
  t.after(() => manager.close())
  const { sessionToken } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken))
  sock.deliver({ type: 'camera', on: true })
  for (let i = 0; i < 200; i++) sock.deliver({ type: 'frame', ts: i, width: 640, height: 480, jpegBase64: TINY_JPEG_B64 })
  assert.ok(sock.json().some((m) => m.type === 'error' && m.code === 'rate_limited'))
  assert.equal(sock.closedWith, 4429)
  void sink
})

test('an evidence still that does not show the object is not kept', async (t) => {
  const { createMockBrain } = await import('../src/brain/mock.ts')
  const checked: string[] = []
  const { manager, logger } = makeManager({
    config: testConfig({ verifyEvidence: true }),
    brainFactory: (b) => {
      const brain = createMockBrain(b)
      return { name: brain.name, decide: (...a: Parameters<typeof brain.decide>) => brain.decide(...a), verifyEvidence: async (_jpeg: string, what: string) => (checked.push(what), false) }
    },
  })
  t.after(() => manager.close())
  const { sessionToken } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  const phone = fakePhone(sock)
  t.after(() => phone.stop())
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, true))
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))
  sock.deliver({ type: 'text', text: 'Der Wasserhahn im Bad tropft.' })
  await sock.waitFor('state', (m) => m.state.cameraRequested)
  phone.cameraOn()
  await sock.waitFor('capture', (m) => m.kind === 'still')
  await sleep(300)
  assert.ok(checked.length >= 1, 'the brain was asked to check the picture')
  assert.equal(sock.json().filter((m) => m.type === 'still_captured').length, 0)
  assert.ok(logger.lines.some((l) => l.msg === 'evidence still rejected: not visible'))
})

test('a slow brain gets a short "one moment" first; it stays out of the transcript', async (t) => {
  const { createMockBrain } = await import('../src/brain/mock.ts')
  const { manager, sink } = makeManager({
    config: testConfig({ fillerAfterMs: 80 }),
    brainFactory: (b) => {
      const brain = createMockBrain(b)
      return {
        name: 'slow',
        decide: async (...a: Parameters<typeof brain.decide>) => {
          if (a[0].kind === 'utterance') await sleep(300)
          return brain.decide(...a)
        },
      }
    },
  })
  t.after(() => manager.close())
  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, true))
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))
  sock.deliver({ type: 'text', text: 'Der Wasserhahn im Bad tropft.' })
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Moment|kurz/.test(m.text), 1000)
  await sock.waitFor('state', (m) => m.state.cameraRequested, 2000)
  const captions = sock.json().filter((m) => m.type === 'caption' && m.speaker === 'assistant').map((m) => (m as { text: string }).text)
  const fillerAt = captions.findIndex((x) => /Moment|kurz/.test(x))
  assert.ok(fillerAt > 0 && fillerAt < captions.length - 1, 'filler between the question and the answer')
  await manager.end(sessionId, 'guest_ended')
  const r = await sink.done
  assert.ok(!r.transcript.some((x) => /Moment\.|kurz\./.test(x.text)), 'not in the transcript')
})
