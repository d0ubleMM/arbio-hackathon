import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test, type TestContext } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import { geminiConversation } from '../src/brain/conversation.ts'
import { CleanlinessComparison } from '../src/cleanliness-comparison.ts'
import type { LiveSessionSink } from '../src/types.ts'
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

for (const [category, approved] of [['heating', false], ['heating', true], ['cleanliness', true]] as const) {
  test(category + ' case requests only its approved completed visit when available: ' + approved, {timeout:6000}, async t => {
    const upstream = new WebSocketServer({host:'127.0.0.1',port:0})
    await once(upstream,'listening')
    t.after(() => upstream.close())
    const address = upstream.address()
    assert.ok(address && typeof address === 'object')
    const openConversation = geminiConversation({apiKey:'fixture',model:'fixture'}, () => new WebSocket('ws://127.0.0.1:'+address.port))
    const {manager,sink} = makeManager({openConversation})
    t.after(() => manager.close())
    const brief = {...cleaningBrief(), category, wantedFacts:[]}
    let calls = 0
    sink.canReviewCompletedWork = (caseRef, id) => approved && caseRef===brief.caseRef && id === sessionId
    sink.compareCleanliness = async input => {
      calls++
      assert.equal(input.referenceMediaId, undefined)
      return {verdict:'dirty',sameArea:true,observation:'A visible stain.',referencePurpose:'before_work',referenceMediaId:'job-photo',sourceTicketId:'job'}
    }
    const connected = once(upstream,'connection')
    const {sessionId,sessionToken} = await manager.create(brief)
    const guest = new FakeSocket()
    assert.equal(manager.attach(sessionToken,guest),true)
    guest.deliver({type:'hello',sessionToken,consent:{recording:false,geminiLive:true},capabilities:{microphone:true,camera:true}})
    const [provider] = await connected as [WebSocket]
    const packet = async () => JSON.parse(String((await once(provider,'message'))[0]))
    const {setup} = await packet()
    assert.equal(JSON.stringify(setup.tools).includes('compare_cleanliness'),approved)
    assert.doesNotMatch(JSON.stringify(setup),/Badezimmer|private source|approved-media/)
    provider.send(JSON.stringify({setupComplete:{}}))
    await packet()
    guest.deliver({type:'camera',on:true})
    guest.deliver({type:'frame',width:80,height:60,ts:1,jpegBase64:jpeg(1),sceneChanged:true})
    let message = await packet()
    while (!message.realtimeInput?.video) message = await packet()
    provider.send(JSON.stringify({toolCall:{functionCalls:[{name:'compare_cleanliness',args:{},id:'review'}]}}))
    message = await packet()
    while (!message.toolResponse) message = await packet()
    assert.equal(message.toolResponse.functionResponses[0].response.accepted,approved)
    assert.equal(calls,approved ? 1 : 0)
    guest.deliver({type:'end'})
    const result = await sink.done
    assert.equal(result.cleanlinessComparison?.sourceTicketId,approved ? 'job' : undefined)
  })
}
