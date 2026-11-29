import assert from 'node:assert/strict'
import { on, once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import { geminiConversation } from '../src/brain/conversation.ts'
import { CleanlinessComparison } from '../src/cleanliness-comparison.ts'
import type { LiveSessionSink, VoiceOut } from '../src/types.ts'
import { FakeSocket, makeManager, memorySink } from './helpers.ts'

function cleaningBrief() {
  return { ...drippingTapBrief(), category: 'cleanliness', reference: [
    { mediaRef: 'unapproved-media', room: 'private source' },
    { mediaRef: 'approved-media', room: 'Badezimmer', cleaningComparisonApproved: true as const },
  ], wantedFacts: [{ key: 'cleanliness.media_verdict', type: 'enum' as const, options: ['normal', 'significant'], description: 'Cleaning verdict' }] }
}

function jpeg(n: number) { return Buffer.from([255, 216, 255, 224, n, 255, 217]).toString('base64') }

async function verifyNativeSceneChange(t: TestContext, changeSignal?: boolean) {
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  const address = upstream.address()
  assert.ok(address && typeof address === 'object')
  const openConversation = geminiConversation({ apiKey: 'fixture', model: 'fixture' }, () => new WebSocket('ws://127.0.0.1:' + address.port))
  const { manager, sink } = makeManager({ openConversation })
  t.after(() => manager.close())
  const inputs: Parameters<NonNullable<LiveSessionSink['compareCleanliness']>>[0][] = []
  const held: (() => void)[] = []
  sink.compareCleanliness = async input => {
    inputs.push(input)
    if (inputs.length >= 2) await new Promise<void>(resolve => { held.push(resolve) })
    return { verdict: 'dirty', sameArea: true, observation: 'Sichtbarer Fleck.', referencePurpose: 'clean_reference', referenceMediaId: 'approved-media' }
  }
  const connection = once(upstream, 'connection')
  const brief = cleaningBrief()
  const { sessionToken, sessionId } = await manager.create(brief)
  const guest = new FakeSocket()
  assert.equal(manager.attach(sessionToken, guest), true)
  guest.deliver({ type: 'hello', sessionToken, consent: { recording: false, geminiLive: true }, capabilities: { microphone: true, camera: true } })
  const [provider] = await connection as [WebSocket]
  let setup = ''
  const frames: string[] = []
  const responses = new Map<string, (result: Record<string, unknown>) => void>()
  provider.on('message', raw => {
    const msg = JSON.parse(raw.toString())
    if (msg.setup) { setup = JSON.stringify(msg.setup); provider.send(JSON.stringify({ setupComplete: {} })) }
    if (msg.realtimeInput?.video) frames.push(msg.realtimeInput.video.data)
    const response = msg.toolResponse?.functionResponses[0]
    if (response) responses.get(response.id)?.(response.response)
  })
  let sequence = 0
  function call(name: string, args: object) {
    const id = String(++sequence)
    const response = new Promise<Record<string, unknown>>(resolve => responses.set(id, resolve))
    provider.send(JSON.stringify({ toolCall: { functionCalls: [{ name, args, id }] } }))
    return response
  }
  await guest.waitFor('state', m => m.state.phase === 'listening')
  assert.match(setup, /compare_cleanliness/)
  assert.match(setup, /Badezimmer/)
  assert.doesNotMatch(setup, /unapproved-media|approved-media|private source|cleanliness\.media_verdict/)
  assert.equal((await call('compare_cleanliness', { referenceSlot: 1 })).accepted, false)
  guest.deliver({ type: 'camera', on: true })
  const camera = (n: number, sceneChanged?: boolean) => guest.deliver({ type: 'frame', width: 120, height: 96, ts: n, jpegBase64: jpeg(n), sceneChanged })
  camera(1, true)
  camera(2, false) // Buffered by the 1 fps native connection. The provider has only seen the first one.
  assert.equal((await call('compare_cleanliness', { referenceMediaId: 'arbitrary' })).accepted, false)
  assert.equal((await call('compare_cleanliness', { referenceSlot: 2 })).accepted, false)
  assert.equal((await call('report_fact', { key: 'cleanliness.media_verdict', value: 'normal', confidence: 1 })).accepted, false)
  const response = await call('compare_cleanliness', { referenceSlot: 1 })
  assert.equal(response.verdict, 'dirty')
  assert.doesNotMatch(JSON.stringify(response), /approved-media/)
  assert.deepEqual(frames, [jpeg(1)])
  assert.equal(inputs.length, 1)
  assert.equal(inputs[0].caseRef, brief.caseRef)
  assert.equal(inputs[0].sessionId, sessionId)
  assert.equal(inputs[0].referenceMediaId, 'approved-media')
  assert.equal(Buffer.from(inputs[0].jpeg).toString('base64'), frames[0])
  assert.equal((await call('compare_cleanliness', { referenceSlot: 1 })).accepted, false)
  while (frames.length < 2) await new Promise(resolve => setTimeout(resolve, 10))
  const late = call('compare_cleanliness', { referenceSlot: 1 })
  while (!held.length) await new Promise(resolve => setTimeout(resolve, 5))
  camera(3, changeSignal) // The guest has turned to a different surface while the second comparison is running.
  assert.equal(inputs[1].active(), false)
  held.shift()!()
  assert.equal((await late).accepted, false)
  while (frames.length < 3) await new Promise(resolve => setTimeout(resolve, 10))
  const last = call('compare_cleanliness', { referenceSlot: 1 })
  while (!held.length) await new Promise(resolve => setTimeout(resolve, 5))
  guest.deliver({ type: 'camera', on: false })
  guest.deliver({ type: 'camera', on: true })
  assert.equal(inputs[2].active(), false)
  held.shift()!()
  assert.equal((await last).accepted, false)
  guest.deliver({ type: 'end' })
  const result = await sink.done
  assert.equal(result.cleanlinessComparison?.verdict, 'dirty')
  assert.equal(result.cleanlinessComparison?.referenceMediaId, 'approved-media')
  assert.deepEqual(result.facts, [])
  assert.deepEqual(sink.media, [])
}

test('native camera compares the transmitted view and rejects a late comparison after a scene change', { timeout: 6000 }, t => verifyNativeSceneChange(t, true))
test('legacy camera without scene flags drops the result when the transmitted image has changed', { timeout: 6000 }, t => verifyNativeSceneChange(t))

test('wrong category, stale or repeated images and the three-comparison limit leave the host untouched', async () => {
  const comparison = new CleanlinessComparison()
  const brief = cleaningBrief()
  const sink = memorySink()
  let calls = 0
  sink.compareCleanliness = async () => {
    calls++
    return { verdict: 'unclear', sameArea: false, observation: 'Stelle verdeckt.', nextView: 'Zeig die Kante von der Seite.' }
  }
  const compare = (n: number, time = 2000) => comparison.compare({ brief, sessionId: 'call', slot: 1, sink,
    now: time, frame: { at: 2000, jpegBase64: jpeg(n) }, active: () => true, redact: s => s })
  brief.category = 'heating'
  assert.equal((await compare(1)).accepted, false)
  brief.category = 'cleanliness'
  assert.equal((await compare(1, 6000)).accepted, false)
  assert.equal(calls, 0)
  assert.match(String((await compare(1)).nextView), /Kante/)
  assert.equal((await compare(2)).accepted, true)
  assert.equal((await compare(1)).accepted, false)
  const last = await compare(3)
  assert.equal(last.verdict, 'unclear')
  assert.equal(last.nextView, undefined)
  assert.match(last.instruction, /human review/)
  assert.equal((await compare(4)).accepted, false)
  assert.equal(calls, 3)
})

test('an unmatched reference stays unclear; the host alone may resolve a ticket-bound before-work image', async () => {
  const brief = cleaningBrief()
  const sink = memorySink()
  let hostCalls = 0
  sink.compareCleanliness = async input => {
    assert.equal(input.referenceMediaId, undefined)
    hostCalls++
    if (hostCalls === 1) return { verdict: 'unclear', sameArea: false, observation: 'Kein passendes Vergleichsbild.', currentDirt: { area: 'bathroom', observation: 'Haare am Beckenrand.' } }
    return { verdict: 'clean', sameArea: true, observation: 'Die Fläche ist jetzt sauber.', referenceMediaId: 'ticket-source', referencePurpose: 'before_work', sourceTicketId: 'cleaning-job' }
  }
  const compare = (n: number) => new CleanlinessComparison().compare({ brief, sessionId: 'call', sink,
    frame: { at: 100, jpegBase64: jpeg(n) }, now: 110, active: () => true, redact: s => s })
  const withoutMatch = await compare(1)
  assert.equal(withoutMatch.verdict, 'unclear')
  assert.equal(withoutMatch.currentDirt?.observation, 'Haare am Beckenrand.')
  assert.equal(hostCalls, 1)
  brief.reference = []
  const response = await compare(2)
  assert.equal(response.verdict, 'clean')
  assert.doesNotMatch(JSON.stringify(response), /ticket-source|cleaning-job/)
  assert.equal(hostCalls, 2)
})

function signal() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function openVisitCall(t: TestContext, category: string, approved = true, heard?: string,
  options: { voiceOut?: VoiceOut; requestsTeamAudio?: (text: string) => boolean } = {}) {
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  const address = upstream.address()
  assert.ok(address && typeof address === 'object')
  const openConversation = geminiConversation({ apiKey: 'fixture', model: 'fixture' }, () => new WebSocket('ws://127.0.0.1:' + address.port), heard ? async () => heard : undefined)
  const { manager, sink } = makeManager({ openConversation, voiceOut: options.voiceOut })
  t.after(() => manager.close())
  const brief = { ...cleaningBrief(), category, wantedFacts: [] }
  const { sessionId, sessionToken } = await manager.create(brief, { requestsTeamAudio: options.requestsTeamAudio })
  sink.canReviewCompletedWork = (caseRef, id) => approved && caseRef === brief.caseRef && id === sessionId
  const connected = once(upstream, 'connection')
  const guest = new FakeSocket()
  assert.equal(manager.attach(sessionToken, guest), true)
  guest.deliver({ type: 'hello', sessionToken, consent: { recording: false, geminiLive: true }, capabilities: { microphone: true, camera: true } })
  const [provider] = await connected as [WebSocket]
  const packets = on(provider, 'message')
  const packet = async () => {
    const next = await packets.next()
    assert.ok(!next.done)
    return JSON.parse(String(next.value[0]))
  }
  const { setup } = await packet()
  provider.send(JSON.stringify({ setupComplete: {} }))
  await packet() // Opening context.
  provider.send(JSON.stringify({ serverContent: { turnComplete: true } }))
  guest.deliver({ type: 'camera', on: true })
  let sequence = 0
  async function frame(n: number) {
    guest.deliver({ type: 'frame', width: 80, height: 60, ts: n, jpegBase64: jpeg(n), sceneChanged: true })
    let message = await packet()
    while (!message.realtimeInput?.video) message = await packet()
    assert.equal(message.realtimeInput.video.data, jpeg(n))
  }
  async function changedScenePrompt() {
    let message = await packet()
    while (!message.clientContent) message = await packet()
    return String(message.clientContent.turns[0].parts[0].text)
  }
  function sendTool(name: string, args: object) {
    const id = String(++sequence)
    provider.send(JSON.stringify({ toolCall: { functionCalls: [{ name, args, id }] } }))
    return id
  }
  type ToolResult = { accepted?: boolean; verdict?: string; ended?: string }
  const replies = new Map<string, ToolResult>()
  async function toolReply(id: string): Promise<ToolResult> {
    const reply = async () => {
      while (!replies.has(id)) {
        const message = await packet()
        const response = message.toolResponse?.functionResponses[0]
        if (response) replies.set(response.id, response.response)
      }
      const answer = replies.get(id)!
      replies.delete(id)
      return answer
    }
    // An accepted finish closes the provider socket and emits the guest's end reason.
    return Promise.race([reply(), sink.done.then(result => ({ ended: result.endReason }))])
  }
  const tool = (name: string, args: object) => toolReply(sendTool(name, args))
  const finish = (reason: 'complete' | 'needs_human') => tool('finish', { reason, summary: ['Review of the reported surface.'] })
  return { sink, setup, provider, guest, frame, changedScenePrompt, sendTool, toolReply, tool, finish }
}

for (const [category, approved] of [['heating', false], ['heating', true], ['cleanliness', true]] as const) {
  test(category + ' case requests only its approved completed visit when available: ' + approved, { timeout: 6000 }, async t => {
    const call = await openVisitCall(t, category, approved)
    let comparisons = 0
    call.sink.compareCleanliness = async input => {
      comparisons++
      assert.equal(input.referenceMediaId, undefined)
      return { verdict: 'dirty', sameArea: true, observation: 'A visible stain.', referencePurpose: 'before_work', referenceMediaId: 'job-photo', sourceTicketId: 'job' }
    }
    assert.equal(JSON.stringify(call.setup.tools).includes('compare_cleanliness'), approved)
    assert.doesNotMatch(JSON.stringify(call.setup), /Badezimmer|private source|approved-media/)
    await call.frame(1)
    assert.equal((await call.tool('compare_cleanliness', {})).accepted, approved)
    assert.equal(comparisons, approved ? 1 : 0)
    call.guest.deliver({ type: 'end' })
    assert.equal((await call.sink.done).cleanlinessComparison?.sourceTicketId, approved ? 'job' : undefined)
  })
}

test('completed cleaning runs one comparison on a fresh view and relays its observation without a model tool request', { timeout: 6000 }, async t => {
  const observation = 'An der Spülenkante ist ein Fleck sichtbar.'
  const call = await openVisitCall(t, 'cleanliness', true, observation)
  let comparisons = 0
  call.sink.compareCleanliness = async input => {
    comparisons++
    assert.equal(input.referenceMediaId, undefined)
    assert.equal(Buffer.from(input.jpeg).toString('base64'), jpeg(1))
    return { verdict: 'dirty', sameArea: true, observation, referencePurpose: 'before_work', referenceMediaId: 'private-job-photo', sourceTicketId: 'private-job' }
  }
  await call.frame(1)
  const prompt = await call.changedScenePrompt()
  assert.match(prompt, /compare_cleanliness/)
  assert.ok(prompt.includes(observation))
  assert.match(prompt, /dirty/)
  assert.doesNotMatch(prompt, /private-job/)
  assert.equal(comparisons, 1)
  // Deterministic provider response to the app's observation, through the real native playback path.
  call.provider.send(JSON.stringify({ serverContent: {
    outputTranscription: { text: observation, finished: true },
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AwAEAA==' } }] }, turnComplete: true,
  } }))
  const caption = await call.guest.waitFor('caption', msg => msg.speaker === 'assistant')
  assert.equal(caption.text, observation)
  await call.guest.waitFor('state', message => message.state.phase === 'speaking')
  assert.ok(call.guest.sent.some(item => item instanceof Uint8Array && Buffer.from(item).toString('base64') === 'AwAEAA=='))
  // The guest already received this finding. A late tool call gets a receipt only.
  assert.deepEqual(await call.tool('compare_cleanliness', {}), { accepted: true, alreadyPresented: true })
  assert.equal(comparisons, 1)
})

test('pointing during a completed cleaning compares the next unmarked preview even when the surface stays still', { timeout: 8500 }, async t => {
  const call = await openVisitCall(t, 'cleanliness')
  const compared: string[] = []
  const marked = jpeg(2)
  const nextUnmarked = jpeg(3)
  const observation = 'There is a stain on the indicated sink rim.'
  call.sink.compareCleanliness = async input => {
    compared.push(Buffer.from(input.jpeg).toString('base64'))
    return { verdict: 'dirty', sameArea: true, observation, referencePurpose: 'before_work', referenceMediaId: 'job-photo', sourceTicketId: 'job' }
  }
  await call.frame(1)
  call.guest.deliver({ type: 'point', source: 'pointer', mode: 'point', x: 0.4, y: 0.5,
    width: 80, height: 60, ts: 2, jpegBase64: marked })
  const heartbeat = setInterval(() => call.guest.deliver({ type: 'frame', width: 80, height: 60,
    ts: Date.now(), jpegBase64: nextUnmarked, sceneChanged: false }), 1400)
  t.after(() => clearInterval(heartbeat))
  assert.match(await call.changedScenePrompt(), /highlight/i)
  call.provider.send(JSON.stringify({ serverContent: { turnComplete: true } }))
  assert.ok((await call.changedScenePrompt()).includes(observation))
  assert.deepEqual(compared, [nextUnmarked])
  assert.equal((await call.finish('complete')).ended, 'complete')
  assert.equal((await call.sink.done).cleanlinessComparison?.referenceMediaId, 'job-photo')
})

for (const verdict of ['clean', 'dirty'] as const) {
  test('completed cleaning can finish after a verified ' + verdict + ' result on the second view', { timeout: 6000 }, async t => {
    const call = await openVisitCall(t, 'cleanliness')
    let comparisons = 0
    call.sink.compareCleanliness = async input => {
      comparisons++
      assert.equal(Buffer.from(input.jpeg).toString('base64'), jpeg(comparisons))
      if (comparisons === 1) return { verdict: 'unclear', sameArea: false, observation: 'The sink rim is out of view.' }
      return { verdict, sameArea: true, observation: verdict === 'clean' ? 'The sink rim is clear.' : 'Stains remain on the sink rim.',
        referencePurpose: 'before_work', referenceMediaId: 'job-photo', sourceTicketId: 'job' }
    }
    await call.frame(1)
    assert.equal((await call.finish('complete')).accepted, false)
    assert.equal((await call.tool('compare_cleanliness', {})).verdict, 'unclear')
    assert.equal((await call.finish('complete')).accepted, false)
    assert.equal(call.sink.results.length, 0)
    await call.frame(2)
    assert.equal((await call.tool('compare_cleanliness', {})).verdict, verdict)
    assert.equal((await call.finish('complete')).ended, 'complete')
    const result = await call.sink.done
    assert.equal(result.cleanlinessComparison?.verdict, verdict)
    assert.equal(result.cleanlinessComparison?.sourceTicketId, 'job')
  })
}

test('a new cleaning view waits for an older comparison and receives its own verdict', { timeout: 6000 }, async t => {
  const call = await openVisitCall(t, 'cleanliness')
  const firstStarted = signal()
  const finishFirst = signal()
  const analyzed: string[] = []
  call.sink.compareCleanliness = async input => {
    const image = Buffer.from(input.jpeg).toString('base64')
    analyzed.push(image)
    if (image === jpeg(1)) {
      firstStarted.resolve()
      await finishFirst.promise
      assert.equal(input.active(), false)
    }
    return { verdict: image === jpeg(1) ? 'dirty' : 'clean', sameArea: true, observation: 'The sink rim is visible.',
      referencePurpose: 'before_work', referenceMediaId: 'job-photo', sourceTicketId: 'job' }
  }
  try {
    await call.frame(1)
    const first = call.sendTool('compare_cleanliness', {})
    await firstStarted.promise
    await call.frame(2)
    const second = call.sendTool('compare_cleanliness', {})
    // This response proves the provider's second request reached the server while the first comparison was pending.
    assert.equal((await call.finish('complete')).accepted, false)
    assert.deepEqual(analyzed, [jpeg(1)])
    finishFirst.resolve()
    assert.equal((await call.toolReply(first)).accepted, false)
    assert.equal((await call.toolReply(second)).verdict, 'clean')
    assert.deepEqual(analyzed, [jpeg(1), jpeg(2)])
    assert.equal((await call.finish('complete')).ended, 'complete')
    assert.equal((await call.sink.done).cleanlinessComparison?.verdict, 'clean')
  } finally { finishFirst.resolve() }
})

test('an unclear completed-cleaning review can transfer to a human', { timeout: 6000 }, async t => {
  const call = await openVisitCall(t, 'cleanliness')
  call.sink.compareCleanliness = async () => ({ verdict: 'unclear', sameArea: false, observation: 'The image does not show the reported sink.' })
  await call.frame(1)
  assert.equal((await call.tool('compare_cleanliness', {})).verdict, 'unclear')
  assert.equal((await call.finish('needs_human')).ended, 'needs_human')
  assert.equal((await call.sink.done).cleanlinessComparison?.verdict, 'unclear')
})

test('a guest requesting a human during a comparison can transfer before it returns', { timeout: 6000 }, async t => {
  const call = await openVisitCall(t, 'cleanliness')
  const entered = signal()
  const held = signal()
  call.sink.compareCleanliness = async () => {
    entered.resolve()
    await held.promise
    return { verdict: 'dirty', sameArea: true, observation: 'Stain on the sink.', referencePurpose: 'before_work', referenceMediaId: 'job-photo', sourceTicketId: 'job' }
  }
  try {
    await call.frame(1)
    call.sendTool('compare_cleanliness', {})
    await entered.promise
    assert.equal((await call.finish('needs_human')).ended, 'needs_human')
    assert.equal((await call.sink.done).cleanlinessComparison, undefined)
  } finally { held.resolve() }
})

test('a guest can end a completed-cleaning review before comparing', { timeout: 6000 }, async t => {
  const call = await openVisitCall(t, 'cleanliness')
  await call.frame(1)
  call.guest.deliver({ type: 'end' })
  const result = await call.sink.done
  assert.equal(result.endReason, 'guest_ended')
  assert.equal(result.cleanlinessComparison, undefined)
})

test('a heating repair with an approved before-work photo can finish its technical diagnosis', { timeout: 6000 }, async t => {
  const call = await openVisitCall(t, 'heating')
  await call.frame(1)
  assert.equal((await call.finish('complete')).ended, 'complete')
  assert.equal((await call.sink.done).cleanlinessComparison, undefined)
})


test('a guest handoff waits for a safety reader whose first audio takes 350 ms', { timeout: 3000 }, async t => {
  const samples = Uint8Array.of(4, 0, 8, 0)
  const voiceOut: VoiceOut = {
    name: 'slow fixture', sampleRate: 24000,
    speak(_text, _options, onAudio) {
      const completed = signal()
      const timer = setTimeout(() => { onAudio(samples); completed.resolve() }, 350)
      return { done: completed.promise, cancel() { clearTimeout(timer); completed.resolve() } }
    },
  }
  const call = await openVisitCall(t, 'cleanliness', true, undefined, { voiceOut, requestsTeamAudio: text => text.includes('Rezeption') })
  call.guest.deliver({ type: 'text', text: 'Es riecht nach Gas. Ich möchte mit der Rezeption sprechen.' })
  assert.equal((await call.sink.done).endReason, 'needs_human')
  const packets = call.guest.sent
  const firstAudio = packets.findIndex(packet => packet instanceof Uint8Array && Buffer.from(packet).equals(samples))
  const end = packets.findIndex(packet => !(packet instanceof Uint8Array) && packet.type === 'ended')
  assert.ok(firstAudio >= 0 && firstAudio < end, 'the guest receives the safety audio before the handoff')
})
