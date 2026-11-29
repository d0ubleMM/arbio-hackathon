import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import WebSocket from 'ws'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import type { ReplacementRemedy } from '../../src/core/contracts/common.ts'
import type { HearReply } from '../src/brain/checked-reply.ts'
import { geminiConversation } from '../src/brain/conversation.ts'
import type { BrainContext } from '../src/types.ts'

class ProviderSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  bufferedAmount = 0
  sent: string[] = []

  send(message: string, done: (error?: Error) => void) {
    this.sent.push(message)
    done()
  }

  receive(message: unknown) {
    this.emit('message', Buffer.from(JSON.stringify(message)))
  }

  close() {
    this.readyState = WebSocket.CLOSED
    this.emit('close')
  }
}

const output = 'The tap is still dripping.'
const audio = Buffer.from([1, 0, 2, 0])
const partial = { serverContent: {
  outputTranscription: { text: output },
  modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: audio.toString('base64') } }] },
} }
const finish = (id: string) => ({ functionCalls: [{ id, name: 'finish', args: { summary: ['The tap drips.'] } }] })
const boundary = { serverContent: { turnComplete: true } }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

function fixture(hear?: HearReply, replacementRemedy?: () => ReplacementRemedy | undefined,
  readCheckedReply?: (text: string, signal: AbortSignal) => Promise<boolean>) {
  const socket = new ProviderSocket()
  const brief = drippingTapBrief()
  const context: BrainContext = {
    brief, state: { phase: 'listening', cameraRequested: false, cameraOn: false, recording: false, evidence: [], steps: [], secondsLeft: 60 },
    facts: [], instructedSteps: [], stepResults: [], capturedEvidence: [], stillsTaken: 0, clipActive: false,
    choices: null, history: [], frame: null, elapsedSeconds: 0, secondsLeft: 60, recordingConsent: false,
  }
  const delivery: string[] = []
  const played: Uint8Array[] = []
  const conversation = geminiConversation({ apiKey: 'fixture', model: 'fixture' }, () => socket as unknown as WebSocket, hear)(brief, {
    context: () => context,
    replacementRemedy,
    readCheckedReply,
    redact: text => text,
    cameraOn: () => false,
    active: () => true,
    ready() {},
    audio(pcm) { played.push(pcm); delivery.push('audio') },
    transcript(speaker, text) { delivery.push(speaker + ': ' + text) },
    interrupt() { delivery.push('interrupt') },
    turnComplete() { delivery.push('turn complete') },
    async tool(call) {
      assert.equal((call as {tool: string}).tool, 'finish')
      delivery.push('finish tool')
      return true
    },
    failed() { delivery.push('failed') },
  })
  socket.emit('open')
  socket.receive({ setupComplete: {} })
  return { socket, conversation, delivery, played }
}

test('native finish waits for the open provider turn and the locally checked spoken reply', async t => {
  const reply = deferred<string>()
  const verifying = deferred<Buffer>()
  const f = fixture(async pcm => { verifying.resolve(pcm); return reply.promise })
  t.after(() => f.conversation.close())

  f.socket.receive(partial)
  f.socket.receive({ toolCall: finish('finish-early') })
  await setImmediate()
  assert.deepEqual(f.delivery, [])
  f.socket.receive(boundary)
  assert.deepEqual(await verifying.promise, audio)
  assert.deepEqual(f.delivery, [])

  reply.resolve(output)
  await setImmediate()
  assert.deepEqual(f.delivery, ['assistant: ' + output, 'audio', 'turn complete', 'finish tool'])
  assert.deepEqual(f.played, [audio])
  assert.match(f.socket.sent.at(-1) ?? '', /"id":"finish-early"[^}]*"accepted":true/)
})

test('native barge-in aborts a reply under local verification and prevents the waiting finish tool', async t => {
  const reply = deferred<string>()
  const verifying = deferred<AbortSignal>()
  const f = fixture(async (_pcm, _language, signal) => { verifying.resolve(signal); return reply.promise })
  t.after(() => f.conversation.close())

  f.socket.receive(partial)
  f.socket.receive({ ...boundary, toolCall: finish('waiting-finish') })
  const signal = await verifying.promise
  f.conversation.interrupt?.()
  assert.equal(signal.aborted, true)
  reply.resolve(output)
  await setImmediate()
  assert.deepEqual(f.delivery, [])
  assert.deepEqual(f.played, [])
  assert.match(f.socket.sent.at(-1) ?? '', /"id":"waiting-finish"[^}]*"accepted":false/)
})

test('an interrupted native provider turn cannot execute stale tools before or on its boundary', async t => {
  const f = fixture(async () => output)
  t.after(() => f.conversation.close())
  f.socket.receive(partial)
  f.conversation.interrupt?.()
  f.socket.receive({ toolCall: finish('stale') })
  f.socket.receive({ ...boundary, toolCall: finish('stale-boundary') })
  await setImmediate()
  assert.deepEqual(f.delivery, [])
  assert.deepEqual(f.played, [])
})

test('native barge-in before the first provider packet drops the old reply and then sends the guest turn', async t => {
  const f = fixture(async () => output)
  t.after(() => f.conversation.close())
  const guestText = 'The handle is loose.'
  f.conversation.interrupt?.()
  f.conversation.event({ kind: 'utterance', text: guestText })
  assert.equal(f.socket.sent.some(message => message.includes(guestText)), false)
  f.socket.receive(partial)
  f.socket.receive({ ...boundary, toolCall: finish('stale-opening-finish') })
  await setImmediate()
  assert.deepEqual(f.delivery, [])
  assert.deepEqual(f.played, [])
  assert.equal(f.socket.sent.filter(message => message.includes(guestText)).length, 1)
})

test('native provider input-transcription fields cannot introduce guest turns', async t => {
  const f = fixture()
  t.after(() => f.conversation.close())
  assert.doesNotMatch(f.socket.sent[0], /inputAudioTranscription/)
  f.socket.receive({ serverContent: {
    inputTranscription: { text: 'Provider-supplied guest text.', finished: true },
    turnComplete: true,
  } })
  await setImmediate()
  assert.deepEqual(f.delivery, [])
  assert.deepEqual(f.played, [])
})

test('native playback checks confirmed replacement evidence again when speech verification finishes', async t => {
  const opening = 'We can offer you a partner hotel room for tonight.'
  const reply = deferred<string>()
  const verifying = deferred<void>()
  let remedy: ReplacementRemedy | undefined = 'accommodation'
  const f = fixture(async () => { verifying.resolve(); return reply.promise }, () => remedy)
  t.after(() => f.conversation.close())
  f.socket.receive({ serverContent: { ...partial.serverContent, outputTranscription: { text: opening } } })
  f.socket.receive(boundary)
  await verifying.promise
  remedy = undefined
  reply.resolve(opening)
  await setImmediate()
  assert.equal(f.played.length, 0)
  assert.ok(f.delivery.some(message => message.startsWith('assistant:')))
  assert.ok(!f.delivery.some(message => message.includes(opening)))
})

test('native playback can synthesize the checked caption while dropping a mismatched paid pitch', async t => {
  const fallback: string[] = []
  const f = fixture(async () => 'Would you like to buy an extra night for €60?', undefined,
    async text => { fallback.push(text); return true })
  t.after(() => f.conversation.close())
  f.socket.receive(partial)
  f.socket.receive(boundary)
  await setImmediate()
  assert.deepEqual(fallback, [output])
  assert.deepEqual(f.played, [])
  assert.deepEqual(f.delivery, ['assistant: ' + output, 'turn complete'])
})
