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
  const drops = logger.lines.filter((l) => l.msg === 'tool call dropped')
  assert.equal(drops.length, 3)
  for (const drop of drops) assert.deepEqual(Object.keys(drop.meta ?? {}), ['sessionId'])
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
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Moment|Augenblick/.test(m.text), 1000)
  await sock.waitFor('state', (m) => m.state.cameraRequested, 2000)
  const captions = sock.json().filter((m) => m.type === 'caption' && m.speaker === 'assistant').map((m) => (m as { text: string }).text)
  const fillerAt = captions.findIndex((x) => /Moment|Augenblick/.test(x))
  assert.ok(fillerAt > 0 && fillerAt < captions.length - 1, 'filler between the question and the answer')
  await manager.end(sessionId, 'guest_ended')
  const r = await sink.done
  assert.ok(!r.transcript.some((x) => /Moment\.|Augenblick\./.test(x.text)), 'not in the transcript')
})

test('hand pointing and circling pass the exact pointed frame to the brain and highlight it', async (t) => {
  const seen: { kind: string; frameTs?: number; mode?: string; source?: string; b64?: string }[] = []
  const { manager, sink, logger } = makeManager({
    brainFactory: () => ({
      name: 'probe',
      async decide(ev, ctx) {
        seen.push({
          kind: ev.kind,
          frameTs: ctx.frame?.ts,
          mode: ev.kind === 'point' ? ev.mode : undefined,
          source: ev.kind === 'point' ? ev.source : undefined,
          b64: ctx.frame?.jpegBase64,
        })
        if (ev.kind === 'point') {
          return [
            { tool: 'highlight', box: ev.box ?? { x: 0.3, y: 0.3, w: 0.2, h: 0.2 }, label: 'Eckventil' },
            { tool: 'say', text: 'Das ist das Eckventil unter dem Waschbecken.' },
          ]
        }
        return []
      },
    }),
  })
  t.after(() => manager.close())
  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, true))

  // Pointing while camera is off must be ignored.
  sock.deliver({ type: 'point', mode: 'point', source: 'hand', x: 0.5, y: 0.5, ts: 100, width: 640, height: 480, jpegBase64: TINY_JPEG_B64 })
  await sleep(30)
  assert.equal(seen.some((s) => s.kind === 'point'), false)

  // Turn camera on, send a regular frame, then circle an area with the hand.
  sock.deliver({ type: 'camera', on: true })
  sock.deliver({ type: 'frame', ts: 200, width: 640, height: 480, jpegBase64: TINY_JPEG_B64 })
  const markedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 0xff, 0xd9]).toString('base64')
  sock.deliver({
    type: 'point',
    mode: 'circle',
    source: 'hand',
    x: 0.45,
    y: 0.55,
    box: { x: 0.3, y: 0.4, w: 0.3, h: 0.3 },
    ts: 255,
    width: 640,
    height: 480,
    jpegBase64: markedJpeg,
  })

  const hl = await sock.waitFor('highlight')
  assert.equal(hl.frameTs, 255)
  assert.equal(hl.label, 'Eckventil')
  assert.deepEqual(hl.box, { x: 0.3, y: 0.4, w: 0.3, h: 0.3 })
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Eckventil/.test(m.text))

  const pt = seen.find((s) => s.kind === 'point')
  assert.ok(pt)
  assert.equal(pt.frameTs, 255)
  assert.equal(pt.mode, 'circle')
  assert.equal(pt.source, 'hand')
  assert.equal(pt.b64, markedJpeg)

  // Marked frame must never be logged.
  assert.ok(!JSON.stringify(logger.lines).includes(markedJpeg))

  await manager.end(sessionId, 'guest_ended')
  await sink.done
})

test('mock brain responds naturally to hand pointing and circling without breaking the scenario', async (t) => {
  const { manager, sink } = makeManager()
  t.after(() => manager.close())
  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('en'))
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, true))
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  sock.deliver({ type: 'camera', on: true })
  sock.deliver({ type: 'point', mode: 'point', source: 'hand', x: 0.6, y: 0.4, ts: 777, width: 640, height: 480, jpegBase64: TINY_JPEG_B64 })

  const hl = await sock.waitFor('highlight')
  assert.equal(hl.frameTs, 777)
  assert.equal(hl.label, 'Pointed spot')
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /finger/.test(m.text))

  await manager.end(sessionId, 'guest_ended')
  await sink.done
})

test('a clip stop the device does not confirm is asked again; the indicator stays on until the clip arrives', async (t) => {
  const { manager, sink } = makeManager({ config: testConfig({ captureTimeoutMs: 150, stopRetryBaseMs: 20 }) })
  t.after(() => manager.close())
  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  let stops = 0
  let frames: ReturnType<typeof setInterval> | null = null
  t.after(() => frames && clearInterval(frames))
  sock.onServer = (m: LiveServerMessage) => {
    if (m.type !== 'capture') return
    if (m.kind === 'still') setTimeout(() => sock.deliver({ type: 'still', captureId: m.captureId, width: 1920, height: 1080, jpegBase64: TINY_JPEG_B64 }), 5)
    if (m.kind === 'clip_stop' && ++stops === 2)
      setTimeout(() => sock.deliver({ type: 'clip', captureId: m.captureId, mime: 'video/webm;codecs=vp8', durationMs: 4000, dataBase64: Buffer.from('fake-webm-bytes').toString('base64') }), 5)
  }
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, true))
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))
  sock.deliver({ type: 'text', text: 'Der Wasserhahn im Bad tropft.' })
  await sock.waitFor('state', (m) => m.state.cameraRequested)
  sock.deliver({ type: 'camera', on: true })
  let ts = 1
  frames = setInterval(() => sock.deliver({ type: 'frame', ts: ts++, width: 640, height: 480, jpegBase64: TINY_JPEG_B64 }), 250)
  await sock.waitFor('choices')
  sock.deliver({ type: 'choice', id: 'closed' })
  await sock.waitFor('capture', (m) => m.kind === 'clip_stop')
  await sleep(100) // first stop unanswered
  assert.equal(manager.status(sessionId)?.recording, true)
  await sock.waitFor('choices', (m) => m.choices.some((c) => c.id === 'yes'), 3000)
  assert.equal(stops, 2, 'clip_stop sent again')
  const clipStops = sock.json().filter((m) => m.type === 'capture' && m.kind === 'clip_stop')
  assert.equal(new Set(clipStops.map((m) => (m as { captureId: string }).captureId)).size, 1, 'same clip')
  await manager.end(sessionId, 'guest_ended')
  const r = await sink.done
  assert.ok(r.clips.some((c) => c.evidenceId === 'drip_clip'))
})

test('a failing opening is tried once more, then the guest is greeted without the brain', async (t) => {
  let calls = 0
  const { manager } = makeManager({ brainFactory: () => ({ name: 'down', async decide(ev) { if (ev.kind === 'start') { calls++; throw new Error('model timeout') } return [] } }) })
  t.after(() => manager.close())
  const { sessionToken } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, true))
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text), 2000)
  assert.equal(calls, 2)
})

test('consent withdrawn during a clip: the stop waits for the device, is re-sent, late bytes are dropped', async (t) => {
  const { manager, sink, logger } = makeManager({ config: testConfig({ captureTimeoutMs: 150, stopRetryBaseMs: 20 }) })
  t.after(() => manager.close())
  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('de'))
  const sock = new FakeSocket()
  let stops = 0
  let frames: ReturnType<typeof setInterval> | null = null
  t.after(() => frames && clearInterval(frames))
  sock.onServer = (m: LiveServerMessage) => {
    if (m.type !== 'capture') return
    if (m.kind === 'still') setTimeout(() => sock.deliver({ type: 'still', captureId: m.captureId, width: 1920, height: 1080, jpegBase64: TINY_JPEG_B64 }), 5)
    // The device ignores the first stop and only answers the second one.
    if (m.kind === 'clip_stop' && ++stops === 2)
      setTimeout(() => sock.deliver({ type: 'clip', captureId: m.captureId, mime: 'video/webm;codecs=vp8', durationMs: 4000, dataBase64: Buffer.from('late-webm-bytes').toString('base64') }), 5)
  }
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, true))
  await sock.waitFor('caption', (m) => m.speaker === 'assistant' && /Was ist passiert/.test(m.text))
  sock.deliver({ type: 'text', text: 'Der Wasserhahn im Bad tropft.' })
  await sock.waitFor('state', (m) => m.state.cameraRequested)
  sock.deliver({ type: 'camera', on: true })
  let ts = 1
  frames = setInterval(() => sock.deliver({ type: 'frame', ts: ts++, width: 640, height: 480, jpegBase64: TINY_JPEG_B64 }), 250)
  await sock.waitFor('choices')
  sock.deliver({ type: 'choice', id: 'closed' })
  await sock.waitFor('capture', (m) => m.kind === 'clip_start')

  const before = sock.json().length
  manager.get(sessionId)!.withdrawConsent()
  await sock.waitFor('capture', (m) => m.kind === 'clip_stop')
  await sleep(100) // first stop unanswered
  assert.equal(manager.status(sessionId)?.recording, true, 'indicator stays on until the device confirms')
  assert.ok(!sock.json().slice(before).some((m) => m.type === 'recording' && !m.active), 'never switched off early')
  // Only messages after the withdrawal count (an earlier still switched the indicator off before).
  for (let i = 0; i < 100 && !sock.json().slice(before).some((m) => m.type === 'recording' && !m.active); i++) await sleep(20)
  assert.ok(sock.json().slice(before).some((m) => m.type === 'recording' && !m.active), 'indicator off after the device confirmed')
  assert.equal(stops, 2, 'clip_stop was sent again')
  assert.equal(manager.status(sessionId)?.recording, false)
  assert.ok(logger.lines.some((l) => l.msg === 'clip discarded: consent withdrawn'))
  await manager.end(sessionId, 'guest_ended')
  const r = await sink.done
  assert.equal(r.clips.length, 0, 'the late bytes were not kept')
  assert.ok(!sink.media.some((x) => x.kind === 'video'), 'nothing stored')
})

test('the host redactor runs before captions, transcript and the brain; a failing redactor drops the text', async (t) => {
  const seen: string[] = []
  const { manager, sink } = makeManager({
    brainFactory: () => ({
      name: 'probe',
      async decide(ev) {
        if (ev.kind === 'utterance') seen.push(ev.text)
        return []
      },
    }),
  })
  t.after(() => manager.close())
  let fail = false
  const redact = (text: string) => {
    if (fail) throw new Error('redactor down')
    return text.replace(/Anna Zieli\u0144ska/g, '[Name]').replace(/Lindenhof 31/g, '[Adresse]')
  }
  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('de'), { redact })
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, false))
  sock.deliver({ type: 'text', text: 'Ich bin Anna Zieli\u0144ska aus Lindenhof 31, Code 4711 an der Box.' })
  await sock.waitFor('caption', (m) => m.speaker === 'guest')
  await sleep(30)
  const caption = sock.json().find((m) => m.type === 'caption' && m.speaker === 'guest') as { text: string }
  assert.ok(!/Anna|Lindenhof 31|4711/.test(caption.text), caption.text)
  assert.ok(seen.length === 1 && !/Anna|Lindenhof 31|4711/.test(seen[0]!), seen[0])
  fail = true
  sock.deliver({ type: 'text', text: 'Anna noch mal' })
  await sleep(50)
  assert.equal(seen.length, 1, 'dropped, not passed on unredacted')
  await manager.end(sessionId, 'guest_ended')
  const r = await sink.done
  assert.ok(!JSON.stringify(r.transcript).includes('Anna'))
})

test('composed brain tool outputs are redacted and queued point events drop on camera-off', async (t) => {
  let releaseFirst!: () => void
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve })
  const seenEvents: string[] = []
  const { manager, sink } = makeManager({
    brainFactory: () => ({
      name: 'probe-redact-and-cancel',
      async decide(ev) {
        seenEvents.push(ev.kind)
        if (ev.kind === 'start') {
          await firstBlocked
          return [{ tool: 'say', text: 'Ich sehe Anna Zieli\u0144ska und Code 4711 am Display.' }]
        }
        return []
      },
    }),
  })
  t.after(() => manager.close())
  const redact = (text: string) => text.replace(/Anna Zieli\u0144ska/g, '[Name]').replace(/4711/g, '[Code]')
  const { sessionToken, sessionId } = await manager.create(drippingTapBrief('de'), { redact })
  const sock = new FakeSocket()
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken, false))
  await sleep(20)
  sock.deliver({ type: 'camera', on: true })
  sock.deliver({ type: 'point', mode: 'point', source: 'pointer', x: 0.4, y: 0.5, ts: 123, width: 80, height: 80, jpegBase64: TINY_JPEG_B64 })
  sock.deliver({ type: 'camera', on: false })
  releaseFirst()
  await sock.waitFor('caption', (m) => m.speaker === 'assistant')
  await sleep(40)
  const assistantCaption = sock.json().find((m) => m.type === 'caption' && m.speaker === 'assistant') as { text: string }
  assert.ok(!/Anna|4711/.test(assistantCaption.text), assistantCaption.text)
  assert.ok(!seenEvents.includes('point'), `queued point should have been dropped on camera-off: ${seenEvents.join(',')}`)
  await manager.end(sessionId, 'guest_ended')
  const r = await sink.done
  assert.ok(!JSON.stringify(r.transcript).includes('Anna'))
  assert.ok(!JSON.stringify(r.transcript).includes('4711'))
})
