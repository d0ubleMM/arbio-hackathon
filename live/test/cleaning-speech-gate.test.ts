import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test, type TestContext } from 'node:test'
import { setImmediate, setTimeout as wait } from 'node:timers/promises'
import WebSocket from 'ws'
import { guestEmergencyGuidance } from '../../src/core/guest-emergency.ts'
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
  reader?: boolean
  greetingBoundary?: boolean
  onRead?: (text: string, signal: AbortSignal) => Promise<void | boolean>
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
  const verifiedAudio: string[] = []
  const handoffs: { captions: string[]; played: string[] }[] = []
  const firstCaption = deferred<string>()
  const comparedFrames: string[] = []
  const comparisonStarted = deferred<void>()
  const conversation = geminiConversation({ apiKey: 'fixture', model: 'gemini-3.8-live' },
    () => socket as unknown as WebSocket, async pcm => {
      const text = heard.get(pcm.readUInt16LE()) ?? ''
      verifiedAudio.push(text)
      return text
    })(brief, {
    reviewWork: brief.category === 'cleanliness',
    context: () => context, cameraOn: () => true, active: () => true,
    redact: text => text.replaceAll('FixtureName', '[guest]'),
    ready() {}, interrupt() {}, turnComplete() {},
    failed() { assert.fail('Unexpected provider failure') },
    async tool(call) {
      if (typeof call !== 'object' || call === null || !('tool' in call) || call.tool !== 'finish' ||
          !('reason' in call) || call.reason !== 'needs_human') return false
      handoffs.push({ captions: [...captions], played: [...played] })
      return true
    },
    transcript(role, text) {
      if (role === 'assistant') { captions.push(text); firstCaption.resolve(text) }
    },
    audio(pcm) { played.push(heard.get(Buffer.from(pcm).readUInt16LE())!) },
    ...(options.reader !== false && { async readCheckedReply(text: string, signal: AbortSignal) {
      const success = await options.onRead?.(text, signal)
      if (success === false || signal.aborted) return false
      played.push(text)
      return true
    } }),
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
  if (options.greetingBoundary !== false) boundary()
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
  function reportGasAndAskForHandoff() {
    conversation.event({ kind: 'utterance', text: 'I smell gas.' })
    // First model action after the guest turn: a tool call with no caption, audio or turn boundary.
    socket.receive({ toolCall: { functionCalls: [{ id: 'emergency', name: 'finish', args: {
      reason: 'needs_human', summary: ['Guest reported a gas smell.'],
    } }] } })
  }
  return { captions, firstCaption, played, verifiedAudio, handoffs, comparedFrames, comparisonStarted,
    show, say, askForComparison, reportGasAndAskForHandoff }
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

test('a silent provider that never closes its opening turn cannot withhold the verified caption', { timeout: 5000 }, async t => {
  const call = cameraCall(t, dirty, { greetingBoundary: false, reader: false })
  call.show(1)
  await call.comparisonStarted.promise
  assert.equal(await call.firstCaption.promise, dirty.observation)
  assert.deepEqual(call.captions, [dirty.observation])
  assert.deepEqual(call.played, [])
})

test('a configured reader that plays no audio leaves the exact verified provider response available once', { timeout: 5000 }, async t => {
  let attempts = 0
  const call = cameraCall(t, dirty, { async onRead() { attempts++; return false } })
  call.show(1)
  await call.comparisonStarted.promise
  await setImmediate()
  assert.ok(attempts > 0)
  assert.deepEqual(call.played, [])
  await call.say(dirty.observation!)
  await call.say(dirty.observation!)
  assert.deepEqual(call.verifiedAudio, [dirty.observation])
  assert.deepEqual(call.played, [dirty.observation])
  assert.deepEqual(call.captions, [dirty.observation])
})

for (const reader of [true, false]) {
  test('a tool-only emergency handoff delivers the gas instruction first ' + (reader ? 'with speech' : 'as a caption'), async t => {
    const call = cameraCall(t, dirty, { reader })
    const guidance = guestEmergencyGuidance('gas', 'en')
    call.reportGasAndAskForHandoff()
    await setImmediate()
    assert.deepEqual(call.handoffs, [{ captions: [guidance], played: reader ? [guidance] : [] }])
    assert.equal(call.comparedFrames.length, 0)
  })
}
