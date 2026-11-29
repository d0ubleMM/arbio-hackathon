import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setImmediate, setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import { geminiConversation } from '../src/brain/conversation.ts'
import type { ComparisonReply } from '../src/cleanliness-comparison.ts'
import type { BrainContext } from '../src/types.ts'

class LocalProvider extends EventEmitter {
  readyState: number = WebSocket.OPEN
  bufferedAmount = 0
  sent: string[] = []
  send(message: string, done: (error?: Error) => void) { this.sent.push(message); done() }
  receive(packet: object) { this.emit('message', Buffer.from(JSON.stringify(packet))) }
  close() { this.readyState = WebSocket.CLOSED }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

const dirty: ComparisonReply = { accepted: true, sameArea: true, verdict: 'dirty', observation: 'The sink rim is visibly dirty.', instruction: 'Explain only this observation.' }
const clean: ComparisonReply = { accepted: true, sameArea: true, verdict: 'clean', observation: 'Die gezeigte Stelle an der Spüle ist sauber.', instruction: 'Explain only this observation.' }

function cameraCall(t: TestContext, result: ComparisonReply, options: {
  category?: 'cleanliness' | 'heating'
  language?: string
  onRead?: (text: string, signal: AbortSignal) => Promise<void>
} = {}) {
  const socket = new LocalProvider()
  const brief = { ...drippingTapBrief(), category: options.category ?? 'cleanliness', language: options.language ?? 'en' }
  const context: BrainContext = {
    brief, state: { phase: 'listening', cameraRequested: false, cameraOn: true, recording: false, evidence: [], steps: [], secondsLeft: 60 },
    facts: [], instructedSteps: [], stepResults: [], capturedEvidence: [], stillsTaken: 0, clipActive: false,
    choices: null, history: [], frame: null, elapsedSeconds: 0, secondsLeft: 60, recordingConsent: false,
  }
  const heard = new Map<number, string>()
  const captions: string[] = []
  const played: string[] = []
  const comparedFrames: string[] = []
  const comparisonStarted = deferred<void>()
  const conversation = geminiConversation({ apiKey: 'fixture', model: 'gemini-3.8-live' },
    () => socket as unknown as WebSocket, async pcm => heard.get(pcm.readUInt16LE()) ?? '')(brief, {
    reviewWork: brief.category === 'cleanliness',
    context: () => context, cameraOn: () => true, active: () => true,
    redact: text => text.replaceAll('FixtureName', '[guest]'),
    ready() {}, interrupt() {}, turnComplete() {},
    failed() { assert.fail('Unexpected provider failure') },
    tool: async () => false,
    transcript(role, text) { if (role === 'assistant') captions.push(text) },
    audio(pcm) { played.push(heard.get(Buffer.from(pcm).readUInt16LE())!) },
    async readCheckedReply(text, signal) {
      await options.onRead?.(text, signal)
      if (signal.aborted) return false
      played.push(text)
      return true
    },
    async compareCleanliness(_slot, frame) {
      assert.ok(frame)
      comparedFrames.push(frame.jpegBase64)
      comparisonStarted.resolve()
      return result
    },
  })
  t.after(() => conversation.close())
  socket.emit('open')
  socket.receive({ setupComplete: {} })
  const boundary = () => socket.receive({ serverContent: { turnComplete: true } })
  boundary() // The provider finished its greeting.
  function show(index: number) {
    const jpeg = Buffer.from([255, 216, 255, 224, index, 255, 217]).toString('base64')
    conversation.frame(jpeg, index, true)
    return jpeg
  }
  async function say(caption: string, spoken = caption) {
    const index = heard.size + 1
    heard.set(index, spoken)
    const chunk = Buffer.alloc(2)
    chunk.writeUInt16LE(index)
    socket.receive({ serverContent: { outputTranscription: { text: caption },
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: chunk.toString('base64') } }] }, turnComplete: true } })
    await setImmediate()
  }
  async function askForComparison() {
    socket.receive({ toolCall: { functionCalls: [{ name: 'compare_cleanliness', args: {}, id: 'late-request' }] } })
    await setImmediate()
    assert.ok(socket.sent.some(packet => packet.includes('"id":"late-request"')), 'provider gets a response to its tool request')
  }
  return { captions, played, comparedFrames, comparisonStarted, show, say, askForComparison }
}

test('a provider cleanliness claim before visual comparison never reaches the guest', async t => {
  const call = cameraCall(t, dirty)
  call.show(1)
  await call.say('The sink is clean.')
  assert.equal(call.comparedFrames.length, 0)
  for (const text of [...call.captions, ...call.played]) assert.doesNotMatch(text, /\bis (?:already )?clean\b/i)
})

test('before comparison the guest can hear safe guidance to show the surface', async t => {
  const call = cameraCall(t, dirty)
  call.show(1)
  await call.say('Please show me the sink rim.')
  assert.equal(call.comparedFrames.length, 0)
  assert.ok(call.played.some(line => /show|point|aim|camera|view|angle/i.test(line)), JSON.stringify(call.played))
  assert.ok(call.captions.some(line => /show|point|aim|camera|view|angle/i.test(line)), JSON.stringify(call.captions))
})

test('an ordinary camera framing question remains audible in a heating call', async t => {
  const call = cameraCall(t, dirty, { category: 'heating' })
  const question = 'Could you show me the thermostat display?'
  call.show(1)
  await call.say(question)
  assert.deepEqual(call.played, [question])
  assert.deepEqual(call.captions, [question])
})

for (const example of [
  { result: dirty, lang: 'en', verdict: /\bdirty\b|\bstain\b/i, wrong: 'The sink is perfectly clean.', wrongVerdict: /\bperfectly clean\b/i },
  { result: clean, lang: 'de', verdict: /\bsauber\b|kein(?:e|en)? (?:Schmutz|Fleck)/i, wrong: 'Die ganze Spüle ist total verdreckt.', wrongVerdict: /\bverdreckt\b/i },
]) {
  test('a ' + example.result.verdict + ' comparison is heard once despite a late tool request and a contradictory provider reply', { timeout: 5000 }, async t => {
    const call = cameraCall(t, example.result, { language: example.lang })
    const frame = call.show(1)
    await call.comparisonStarted.promise
    await setImmediate() // The automatic result can now be announced to the provider.
    await call.say(example.wrong)
    // The automatic result must already be usable without a second request from the model.
    assert.equal(call.played.filter(line => example.verdict.test(line)).length, 1, JSON.stringify(call.played))
    await call.askForComparison()
    await call.say(example.result.observation!)
    assert.deepEqual(call.comparedFrames, [frame])
    for (const delivered of [call.played, call.captions]) {
      assert.ok(delivered.every(line => !example.wrongVerdict.test(line)), JSON.stringify(delivered))
      assert.equal(delivered.filter(line => example.verdict.test(line)).length, 1, JSON.stringify(delivered))
    }
  })
}

test('a changed scene cancels synthesis of a verified observation before its audio can play', { timeout: 5000 }, async t => {
  const synthesizing = deferred<AbortSignal>()
  const release = deferred<void>()
  const call = cameraCall(t, dirty, { async onRead(_text, signal) { synthesizing.resolve(signal); await release.promise } })
  try {
    call.show(1)
    await call.comparisonStarted.promise
    await setImmediate()
    // Matching caption, deliberately mismatched provider sound. A trusted local voice must read the grounded text.
    await call.say(dirty.observation!, 'FixtureName says the entire apartment is clean.')
    const signal = await synthesizing.promise
    call.show(2)
    await setImmediate()
    assert.equal(signal.aborted, true, 'the replacement view withdraws the old observation from playback')
    release.resolve()
    await wait(0)
    assert.deepEqual(call.played, [])
  } finally { release.resolve() }
})
