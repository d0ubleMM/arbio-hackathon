import { test } from 'node:test'
import assert from 'node:assert/strict'
import { briefFor } from '../dev/sample-brief.ts'
import { FakeSocket, TINY_JPEG_B64, hello, makeManager } from './helpers.ts'
import type { LiveServerMessage } from '../src/types.ts'

/** Plays a scenario as a cooperative guest: camera on when asked, answers every choice with `pick`. */
async function play(scenario: string, lang: 'de' | 'en', pick: (ids: string[]) => string) {
  const { manager, sink, logger } = makeManager()
  const { sessionToken } = await manager.create(briefFor(scenario, lang))
  const sock = new FakeSocket()
  let frames: ReturnType<typeof setInterval> | null = null
  sock.onServer = (m: LiveServerMessage) => {
    if (m.type === 'state' && m.state.cameraRequested && !m.state.cameraOn && !frames) {
      sock.deliver({ type: 'camera', on: true })
      let ts = 1
      frames = setInterval(() => sock.deliver({ type: 'frame', ts: ts++, width: 640, height: 480, jpegBase64: TINY_JPEG_B64 }), 250)
    }
    if (m.type === 'capture' && m.kind === 'still') setTimeout(() => sock.deliver({ type: 'still', captureId: m.captureId, width: 1920, height: 1080, jpegBase64: TINY_JPEG_B64 }), 5)
    if (m.type === 'capture' && m.kind === 'clip_stop')
      setTimeout(() => sock.deliver({ type: 'clip', captureId: m.captureId, mime: 'video/mp4', durationMs: 5000, dataBase64: Buffer.from('mp4').toString('base64') }), 5)
    if (m.type === 'choices') setTimeout(() => sock.deliver({ type: 'choice', id: pick(m.choices.map((c) => c.id)) }), 5)
    if (m.type === 'caption' && m.speaker === 'assistant' && /Was ist passiert|What happened/.test(m.text)) sock.deliver({ type: 'text', text: 'Es tropft.' })
  }
  manager.attach(sessionToken, sock.asContract())
  sock.deliver(hello(sessionToken))
  try {
    const result = await Promise.race([sink.done, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`${scenario} did not finish`)), 25_000))])
    const drops = logger.lines.filter((l) => /dropped/.test(l.msg))
    return { result, drops }
  } finally {
    if (frames) clearInterval(frames)
    await manager.close()
  }
}

for (const lang of ['de', 'en'] as const) {
  test(`S01 boiler F.28 (${lang}): coached reset, display + type plate`, async () => {
    const { result, drops } = await play('s01', lang, (ids) => (ids.includes('not_yet') ? 'not_yet' : ids[0]!))
    assert.deepEqual(drops, [])
    assert.equal(result.endReason, 'complete')
    assert.deepEqual(result.missingEvidence, [])
    assert.deepEqual(result.selfHelp.map((s) => [s.stepId, s.worked]), [['reset_once', false]])
    const f = Object.fromEntries(result.facts.map((x) => [x.key, x.value]))
    assert.equal(f.error_code, 'F.28')
    assert.equal(f.fault_returns, true)
  })

  test(`S01 boiler (${lang}): reset already done today -> no second reset`, async () => {
    const { result, drops } = await play('s01', lang, (ids) => (ids.includes('already') ? 'already' : ids[0]!))
    assert.deepEqual(drops, [])
    assert.equal(result.selfHelp.length, 0)
    assert.deepEqual(result.missingEvidence, ['restart_clip'])
  })

  test(`S05 flat not clean (${lang}): room walk with evidence per finding`, async () => {
    const { result, drops } = await play('s05', lang, (ids) => ids[0]!)
    assert.deepEqual(drops, [])
    assert.equal(result.endReason, 'complete')
    assert.deepEqual(result.missingEvidence, ['sofa_bed'])
    assert.equal(result.stills.length, 4)
  })

  test(`S03 mould (${lang}): overview, close-up, behind the machine`, async () => {
    const { result, drops } = await play('s03', lang, (ids) => ids[0]!)
    assert.deepEqual(drops, [])
    assert.deepEqual(result.missingEvidence, [])
    assert.ok(result.facts.some((x) => x.key === 'damp_smell' && x.value === true))
  })

  test(`dripping tap (${lang})`, async () => {
    const { result, drops } = await play('tap', lang, (ids) => (ids.includes('no') ? 'no' : ids[0]!))
    assert.deepEqual(drops, [])
    assert.equal(result.endReason, 'complete')
    assert.deepEqual(result.missingEvidence, ['valves_photo'])
  })
}
