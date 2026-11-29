import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { configFromEnv, createLiveInspection, createMockVoiceOut, silentLogger } from '../src/index.ts'
import { createLocalVoiceIn } from '../src/voice/local.ts'
import type { VoiceInHandlers } from '../src/types.ts'

const voice = Buffer.alloc(640)
for (let i = 0; i < 320; i++) voice.writeInt16LE(Math.round(5000 * Math.sin(i / 12)), i * 2)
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

test('legacy live turns use 16 kHz PCM in the local recognizer after silence', async () => {
  const { events, handlers } = status()
  const port = createLocalVoiceIn(config, async (selected, pcm, language, options) => {
    assert.equal(selected, config)
    assert.equal(language, 'de')
    assert.equal(options?.sampleRate, 16000)
    assert.deepEqual(pcm.subarray(0, voice.length), voice)
    return 'Das Wasser ist kalt.'
  })
  const session = port.open({ language: 'de' }, handlers)
  assert.equal(session.isSpeaking?.(), false)
  for (let x = 0; x < 20; x++) session.push(voice)
  assert.equal(session.isSpeaking?.(), true)
  for (let x = 0; x < 33; x++) session.push(quiet)
  assert.equal(session.isSpeaking?.(), true)
  await setImmediate()
  assert.equal(session.isSpeaking?.(), false)
  assert.deepEqual(events, ['start', 'Das Wasser ist kalt.'])
  session.close()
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
  assert.deepEqual(events, ['start', 'start'])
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
  capture.push(voice)
  for (let i = 0; i < 40; i++) capture.push(quiet)
  capture.endTurn()
  await setImmediate()
  assert.deepEqual(events, [])
  capture.close()
})

test('a steady input above the initial floor does not generate repeated maximum-length turns', async () => {
  const { events, handlers } = status()
  const capture = createLocalVoiceIn(config, async () => '[BLANK_AUDIO]')
    .open({ language: 'en' }, handlers)
  for (let i = 0; i < 2400; i++) capture.push(voice)
  await setImmediate()
  assert.deepEqual(events, ['start'])
  capture.close()
})
