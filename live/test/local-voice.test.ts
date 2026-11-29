import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import { configFromEnv, createLiveInspection, createMockVoiceOut, silentLogger } from '../src/index.ts'
import { createLocalVoiceIn, LocalVoiceBusy } from '../src/voice/local.ts'
import type { VoiceInHandlers, VoiceInSession } from '../src/types.ts'
import { FakeSocket, hello, makeManager } from './helpers.ts'

function pitchedFrame(amplitude = 5000, divisor = 12, offset = 0) {
  const frame = Buffer.alloc(640)
  for (let i = 0; i < 320; i++) frame.writeInt16LE(Math.round(amplitude * Math.sin((offset + i) / divisor)), i * 2)
  return frame
}

const voice = pitchedFrame()
const changedPitch = pitchedFrame(5000, 9)
const quiet = Buffer.alloc(640)
const config = { modelPath: '/fixture/model' }

function status() {
  const events: string[] = []
  const handlers: VoiceInHandlers = {
    onSpeechStart: () => events.push('start'),
    onPartial: () => events.push('partial'),
    onFinal: text => events.push(text),
    onError: error => events.push(error.message),
  }
  return { events, handlers }
}

function utter(session: Pick<VoiceInSession, 'push'>, frame = voice, change = frame) {
  for (let i = 0; i < 20; i++) session.push(i < 10 ? frame : change)
  for (let i = 0; i < 33; i++) session.push(quiet)
}

test('legacy live turns use 16 kHz PCM in the local recognizer after silence', async () => {
  const port = createLocalVoiceIn(config, async (selected, pcm, language, options) => {
    assert.equal(selected, config)
    assert.equal(language, 'de')
    assert.equal(options?.sampleRate, 16000)
    assert.deepEqual(pcm.subarray(0, voice.length), voice)
    return 'Das Wasser ist kalt.'
  })
  for (const ending of [voice, changedPitch]) {
    const { events, handlers } = status()
    const session = port.open({ language: 'de' }, handlers)
    assert.equal(session.isSpeaking?.(), false)
    for (let x = 0; x < 10; x++) session.push(voice)
    for (let x = 0; x < 10; x++) session.push(ending)
    assert.equal(session.isSpeaking?.(), true)
    assert.deepEqual(events, ending === voice ? [] : ['start'])
    for (let x = 0; x < 33; x++) session.push(quiet)
    assert.equal(session.isSpeaking?.(), true)
    await setImmediate()
    assert.equal(session.isSpeaking?.(), false)
    assert.deepEqual(events, ['start', 'Das Wasser ist kalt.'])
    session.close()
  }
})

test('closing the call cancels local speech processing and discards a late result', async () => {
  const { events, handlers } = status()
  let complete: ((text: string) => void) | undefined
  let signal: AbortSignal | undefined
  const session = createLocalVoiceIn(config, (_config, _audio, _language, options) => {
    signal = options?.signal
    return new Promise(resolve => { complete = resolve })
  }).open({ language: 'en' }, handlers)
  for (let x = 0; x < 20; x++) session.push(voice)
  session.endTurn()
  session.close()
  assert(signal?.aborted)
  complete?.('Late words')
  await setImmediate()
  assert.deepEqual(events, ['start'])
})

test('real provider modes without a local model leave microphone transcription unavailable', async () => {
  const { events, handlers } = status()
  const session = createLocalVoiceIn(undefined, async () => { assert.fail('Disabled voice started a transcriber') })
    .open({ language: 'en' }, handlers)
  for (let x = 0; x < 20; x++) session.push(voice)
  session.endTurn()
  assert.deepEqual(events, [])

  for (const env of [{ GRADIUM_API_KEY: 'fixture' }, { GEMINI_API_KEY: 'fixture' }]) {
    const logging: string[] = []
    const manager = createLiveInspection({
      config: configFromEnv(env),
      sink: { async storeMedia() { return { mediaRef: 'fixture' } }, async loadMedia() { return undefined }, progress() {}, async completed() {} },
      logger: { ...silentLogger, info: (_message, fields) => logging.push(String(fields?.voiceIn)) },
      voiceOut: createMockVoiceOut(),
    })
    assert.deepEqual(logging, ['unavailable'])
    await manager.close()
  }
})

test('a guest speech turn selects the detected language and ignores silence and no-speech markers', async () => {
  const { events, handlers } = status()
  const languages: (string | undefined)[] = []
  const received: string[] = []
  const recognition = { label: 'upset', confidence: 0.89, model: 'local' } as const
  const replies = ['The tap drips.', '[BLANK_AUDIO]']
  const port = createLocalVoiceIn(config, async () => ({
    text: replies.shift()!, detectedLanguage: { language: 'en', confidence: 0.96 },
  }), (_pcm, language) => { languages.push(language); return recognition })
  const capture = port.open({ language: 'de' }, { ...handlers,
    onFinal: (text, value) => { received.push(text); assert.deepEqual(value, recognition) },
  })
  for (let turn = 0; turn < 2; turn++) {
    for (let x = 0; x < 20; x++) capture.push(voice)
    capture.endTurn()
    await setImmediate()
  }
  capture.close()
  assert.deepEqual(received, ['The tap drips.'])
  assert.deepEqual(languages, ['en'])
  assert.deepEqual(events, ['start', 'start', 'Local speech was not understood'])
})

test('a locally verified assistant reply can play only the approved words in an issue call', async () => {
  const { checkReply } = await import('../src/brain/checked-reply.ts')
  const checked = async (caption: string, spoken: string) => checkReply(caption, [voice], 'en',
    text => text.replaceAll('FixtureSurname', '[guest]'), async () => spoken, new AbortController().signal)
  assert.deepEqual(await checked('Check the router.', 'Check the router!'), { text: 'Check the router.', play: true })
  assert.equal((await checked('Check the router.', 'Would you like to book paid parking?')).play, false)
  assert.equal((await checked('Check the router.', 'Ask FixtureSurname.')).play, false)
  const upsell = await checked('Would you like to book paid parking?', 'Would you like to book paid parking?')
  assert.equal(upsell.play, false)
  assert.doesNotMatch(upsell.text, /paid parking/i)
})

test('a single short acoustic transient does not interrupt the assistant', async () => {
  const { events, handlers } = status()
  const capture = createLocalVoiceIn(config, async () => { assert.fail('A transient opened transcription') })
    .open({ language: 'en' }, handlers)
  for (let i = 0; i < 6; i++) capture.push(voice)
  for (let i = 0; i < 40; i++) capture.push(quiet)
  capture.endTurn()
  await setImmediate()
  assert.deepEqual(events, [])
  capture.close()
})

test('a steady input above the initial floor does not generate repeated maximum-length turns', async () => {
  const { events, handlers } = status()
  let transcriptions = 0
  const capture = createLocalVoiceIn(config, async () => { transcriptions++; return '[BLANK_AUDIO]' })
    .open({ language: 'en' }, handlers)
  for (let i = 0; i < 2_400; i++) capture.push(pitchedFrame(3400 + 500 * Math.sin(i / 5), 21, i * 320))
  for (let i = 0; i < 33; i++) capture.push(quiet)
  await setImmediate()
  assert.equal(transcriptions, 0)
  assert.deepEqual(events, [])
  capture.close()
})

test('a held vowel stays in the transcription on changing pitch, explicit completion or silence', async () => {
  const { events, handlers } = status()
  const captured: Buffer[] = []
  const capture = createLocalVoiceIn(config, async (_selected, pcm) => {
    captured.push(pcm)
    return 'The tap still drips.'
  }).open({ language: 'en' }, handlers)
  for (let i = 0; i < 40; i++) capture.push(voice)
  assert.deepEqual(events, [])
  assert.equal(captured.length, 0)
  utter(capture, changedPitch)
  await setImmediate()
  assert.deepEqual(events, ['start', 'The tap still drips.'])
  assert.equal(captured.length, 1)
  assert.deepEqual(captured[0]!.subarray(0, 40 * voice.length), Buffer.concat(Array(40).fill(voice)))
  assert.deepEqual(captured[0]!.subarray(40 * voice.length, 41 * voice.length), changedPitch)

  for (let i = 0; i < 40; i++) capture.push(voice)
  capture.endTurn()
  await setImmediate()
  assert.equal(captured.length, 2)
  assert.deepEqual(captured[1], Buffer.concat(Array(40).fill(voice)))
  assert.deepEqual(events, ['start', 'The tap still drips.', 'start', 'The tap still drips.'])

  for (let i = 0; i < 40; i++) capture.push(voice)
  for (let i = 0; i < 33; i++) capture.push(quiet)
  await setImmediate()
  assert.equal(captured.length, 3)
  assert.deepEqual(captured[2]!.subarray(0, 40 * voice.length), Buffer.concat(Array(40).fill(voice)))
  assert.deepEqual(events.slice(-2), ['start', 'The tap still drips.'])
  capture.close()
})

test('a prolonged matching tone releases the camera hold and cannot crowd new speech out of the decoder', async () => {
  const { events, handlers } = status()
  const captured: Buffer[] = []
  const capture = createLocalVoiceIn(config, async (_selected, pcm) => {
    captured.push(pcm)
    return 'The tap still drips.'
  }).open({ language: 'en' }, handlers)
  for (let i = 0; i < 1200; i++) capture.push(voice)
  assert.equal(capture.isSpeaking?.(), false)
  assert.equal(captured.length, 0)

  utter(capture, changedPitch)
  await setImmediate()
  assert.deepEqual(events, ['start', 'The tap still drips.'])
  assert.equal(captured.length, 1)
  assert.equal(captured[0]!.length, (75 + 20 + 33) * voice.length)
  assert.deepEqual(captured[0]!.subarray(75 * voice.length, 76 * voice.length), changedPitch)
  capture.close()
})

test('a brief affirmation waits for words, while a similar undecodable sound does not ask for a repeat', async () => {
  const { events, handlers } = status()
  const results = ['Ja.', '[BLANK_AUDIO]', '[BLANK_AUDIO]', '[BLANK_AUDIO]']
  const capture = createLocalVoiceIn(config, async () => results.shift()!).open({ language: 'de' }, handlers)
  for (let turn = 0; turn < 4; turn++) {
    for (let i = 0; i < 8; i++) capture.push(voice)
    assert.equal(capture.isSpeaking?.(), true)
    assert.deepEqual(events, turn === 0 ? [] : ['start', 'Ja.'])
    for (let i = 0; i < 33; i++) capture.push(quiet)
    assert.equal(capture.isSpeaking?.(), true)
    await setImmediate()
    assert.equal(capture.isSpeaking?.(), false)
  }
  assert.deepEqual(results, [])
  assert.deepEqual(events, ['start', 'Ja.'])
  capture.close()
})

test('fluctuating low-frequency rumble does not open a transcription slot', async () => {
  const { events, handlers } = status()
  let transcriptions = 0
  const capture = createLocalVoiceIn(config, async () => { transcriptions++; return '[BLANK_AUDIO]' })
    .open({ language: 'en' }, handlers)
  for (let burst = 0; burst < 4; burst++) {
    for (let i = 0; i < 18; i++) capture.push(pitchedFrame(3100 + 700 * Math.sin(i / 4), 48, i * 320))
    for (let i = 0; i < 33; i++) capture.push(quiet)
  }
  await setImmediate()
  assert.equal(transcriptions, 0)
  assert.deepEqual(events, [])
  capture.close()
})

test('same-session utterances wait in order while Whisper is pending and overflow asks for a repeat', async () => {
  const { events, handlers } = status()
  const pending: { sample: number; resolve(text: string): void }[] = []
  const errors: Error[] = []
  const capture = createLocalVoiceIn(config, async (_selected, pcm) => new Promise(resolve => {
    pending.push({ sample: pcm.readInt16LE(2), resolve })
  })).open({ language: 'en' }, { ...handlers, onError: error => errors.push(error) })
  const levels = [4_000, 5_000, 6_000, 7_000]
  const frames = levels.map(amplitude => pitchedFrame(amplitude))
  for (const [index, frame] of frames.entries()) utter(capture, frame, pitchedFrame(levels[index], 9))
  assert.deepEqual(events, ['start', 'start', 'start', 'start'])
  assert.equal(pending.length, 1)
  assert.equal(errors.length, 1)
  assert(errors[0] instanceof LocalVoiceBusy)
  for (const [index, text] of ['First turn', 'Second turn', 'Third turn'].entries()) {
    assert.equal(pending[index]?.sample, frames[index]?.readInt16LE(2))
    pending[index]!.resolve(text)
    await setImmediate()
  }
  assert.deepEqual(events, ['start', 'start', 'start', 'start', 'First turn', 'Second turn', 'Third turn'])
  assert.equal(pending.length, 3)
  capture.close()
})

test('a third caller waits for a worker, and closing a queued caller discards only their audio', async () => {
  const pending: { language: string; resolve(text: string): void }[] = []
  const port = createLocalVoiceIn(config, (_selected, _pcm, language) => new Promise(resolve => {
    pending.push({ language, resolve })
  }))
  const callers = ['en', 'de', 'fr', 'es'].map(language => {
    const { events, handlers } = status()
    return { events, capture: port.open({ language }, handlers) }
  })
  for (const caller of callers) utter(caller.capture)
  assert.deepEqual(pending.map(turn => turn.language), ['en', 'de'])
  assert.deepEqual(callers[2]!.events, [])
  callers[3]!.capture.close()
  pending[0]!.resolve('First caller')
  await setImmediate()
  assert.deepEqual(pending.map(turn => turn.language), ['en', 'de', 'fr'])
  pending[1]!.resolve('Second caller')
  pending[2]!.resolve('Third caller')
  await setImmediate()
  assert.deepEqual(callers.map(caller => caller.events), [
    ['start', 'First caller'], ['start', 'Second caller'], ['start', 'Third caller'], [],
  ])
  for (const caller of callers) caller.capture.close()
})

test('strong varying fan and street noise does not interrupt, while speech through it still transcribes', async () => {
  const { events, handlers } = status()
  const seen: number[] = []
  const capture = createLocalVoiceIn(config, async (_selected, pcm) => {
    seen.push(pcm.length)
    return 'The heating is still broken.'
  }).open({ language: 'en' }, handlers)
  let seed = 123456
  let low = 0
  let position = 0
  let pitchPhase = 0
  function background(index: number, includeSpeech: boolean) {
    const frame = Buffer.alloc(640)
    const envelope = 0.65 + 0.25 * Math.sin(index * 0.41) + 0.17 * Math.cos(index * 0.83)
    const pitch = 140 + 56 * Math.sin(index * 0.21)
    for (let i = 0; i < 320; i++, position++) {
      seed = (1664525 * seed + 1013904223) >>> 0
      const random = seed / 0xffffffff * 2 - 1
      low = low * 0.93 + random * 0.07
      const hum = 290 * Math.sin(position * 2 * Math.PI * 53 / 16000)
      const noise = envelope * (random * 3_000 + low * 1_200) + hum
      pitchPhase += pitch * 2 * Math.PI / 16000
      const voice = includeSpeech ? (5200 + 900 * Math.sin(index * 0.49)) *
        (Math.sin(pitchPhase) + 0.28 * Math.sin(2 * pitchPhase)) : 0
      frame.writeInt16LE(Math.round(noise + voice), i * 2)
    }
    return frame
  }
  for (let i = 0; i < 2_400; i++) capture.push(background(i, false))
  await setImmediate()
  assert.deepEqual(events, [])

  // Web clients send 100 ms packets. Room transport can use separate 20 ms packets.
  for (let index = 0; index < 80; index += 5) {
    capture.push(Buffer.concat(Array.from({ length: 5 }, (_, i) => background(index + i, index < 40))))
    if (index === 35) assert.deepEqual(events, ['start'])
  }
  await setImmediate()
  assert.deepEqual(events, ['start', 'The heating is still broken.'])
  assert.equal(seen.length, 1)
  assert(seen[0]! >= 640 * 40)
  capture.close()
})

test('a live guest receives a repeat prompt when the local recognizer cannot decode their turn', async () => {
  const voiceIn = createLocalVoiceIn(config, async () => '[BLANK_AUDIO]')
  const { manager } = makeManager({ voiceIn })
  try {
    const { sessionToken } = await manager.create({ ...drippingTapBrief(), language: 'en' })
    const guest = new FakeSocket()
    assert.ok(manager.attach(sessionToken, guest))
    guest.deliver(hello(sessionToken, false))
    guest.deliver({ type: 'audio_format', encoding: 'pcm16', sampleRate: 16_000, channels: 1 })
    utter({ push: frame => guest.deliver(frame) }, voice, changedPitch)

    const repeat = await guest.waitFor('caption', message => message.text === 'Could you repeat your last sentence, please?')
    assert.equal(repeat.speaker, 'assistant')
    assert(!guest.json().some(message => message.type === 'caption' && message.speaker === 'guest'))
  } finally {
    await manager.close()
  }
})
