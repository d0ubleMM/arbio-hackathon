import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import type { OpenConversation } from '../src/brain/conversation.ts'
import type { VoiceInHandlers } from '../src/types.ts'
import { configFromEnv } from '../src/config.ts'
import { FakeSocket, hello, makeManager, TINY_JPEG_B64 } from './helpers.ts'

test('Web and linked WhatsApp calls require consent before starting the case provider and stop it on disconnect or revocation', async () => {
  const calls: { callbacks: Parameters<OpenConversation>[1]; frames: string[]; audio: number[]; closed: boolean }[] = []
  const openConversation: OpenConversation = (_brief, callbacks) => {
    const call = { callbacks, frames: [] as string[], audio: [] as number[], closed: false }
    calls.push(call)
    queueMicrotask(callbacks.ready)
    return {
      audio(pcm: Uint8Array) { call.audio.push(pcm.byteLength) }, frame(jpeg) { call.frames.push(jpeg) },
      endAudio() {}, event() {}, close() { call.closed = true },
    }
  }
  const { manager, sink } = makeManager({openConversation})
  let allowed = true
  try {
    const brief = drippingTapBrief()
    brief.wantedFacts.push({key:'note',type:'text',description:'Visible issue'})
    const { sessionToken } = await manager.create(brief, {
      active: () => allowed, redact: text => text.replaceAll('FixtureSurname', '[guest]'),
    })
    const start = () => {
      const socket = new FakeSocket()
      assert.equal(manager.attach(sessionToken, socket), true)
      socket.deliver({type:'hello',sessionToken,consent:{recording:false,geminiLive:true},capabilities:{microphone:true,camera:true}})
      return socket
    }
    const unconfirmed = new FakeSocket()
    manager.attach(sessionToken, unconfirmed)
    unconfirmed.deliver(hello(sessionToken, false))
    assert.equal(unconfirmed.closedWith, 4401)
    assert.equal(calls.length, 0)

    const first = start()
    const c = calls[0]!
    const frame = {type:'frame',width:80,height:80,ts:10,jpegBase64:TINY_JPEG_B64} as const
    first.deliver(frame)
    first.deliver(new Uint8Array(160))
    assert.equal(c.frames.length + c.audio.length, 0)
    first.deliver({type:'audio_format',encoding:'pcm16',sampleRate:16000,channels:1})
    first.deliver(new Uint8Array(160))
    first.deliver({type:'camera',on:true})
    first.deliver(frame)
    first.deliver({type:'camera',on:false})
    first.deliver(frame)
    assert.deepEqual(c.frames, [frame.jpegBase64])
    assert.deepEqual(c.audio, [])
    c.callbacks.audio(new Uint8Array(100))
    c.callbacks.interrupt()
    assert.ok(first.sent.some(item => item instanceof Uint8Array && item.length === 100))
    assert.ok(first.json().some(item => item.type === 'audio_flush'))
    assert.equal(await c.callbacks.tool({tool:'report_fact',key:'unlisted',value:'test',confidence:1}), false)

    assert.equal(await c.callbacks.tool({tool:'report_fact',key:'note',value:'FixtureSurname saw the display',confidence:1}), true)
    first.close()
    assert.ok(c.closed)
    const resumed = start()
    c.callbacks.audio(new Uint8Array(128))
    assert.ok(!resumed.sent.some(item => item instanceof Uint8Array))
    allowed = false
    calls[1]!.callbacks.audio(new Uint8Array(128))
    const result = await sink.done
    assert.equal(result.endReason, 'timeout')
    assert.equal(result.facts.find(f => f.key === 'note')?.value, '[guest] saw the display')
    assert.ok(calls[1]!.closed)
    assert.ok(!resumed.sent.some(item => item instanceof Uint8Array))
  } finally { await manager.close() }
})

test('only a host-enabled handoff follows an immediate guest request from local speech or typed chat', async () => {
  for (const mode of ['spoken', 'typed', 'ordinary'] as const) {
    let callbacks!: Parameters<OpenConversation>[1]
    let voice!: VoiceInHandlers
    const { manager, sink } = makeManager({
      voiceIn: { name: 'fixture', open(_ctx, handlers) {
        voice = handlers
        return { push() {}, endTurn() {}, close() {} }
      } },
      openConversation: (_brief, c) => {
        callbacks = c
        queueMicrotask(c.ready)
        return { audio() {}, frame() {}, endAudio() {}, event() {}, close() {} }
      },
    })
    try {
      const request = 'Ich möchte jetzt mit einem Mitarbeiter sprechen.'
      const matcher = (text: string) => text === request || text === 'I want to speak to a person.'
      const { sessionToken } = await manager.create(drippingTapBrief(), {
        requestsTeamAudio: mode === 'ordinary' ? undefined : matcher,
      })
      const guest = new FakeSocket()
      assert.equal(manager.attach(sessionToken, guest), true)
      guest.deliver({
        type: 'hello',
        sessionToken,
        consent: { recording: false, geminiLive: true },
        capabilities: { microphone: true, camera: true },
      })
      callbacks.transcript('assistant', request)
      voice.onFinal('Ich möchte nicht mit einem Mitarbeiter sprechen.')
      assert.ok(!guest.json().some((m) => m.type === 'ended'))
      if (mode === 'typed') guest.deliver({ type: 'text', text: 'I want to speak to a person.' })
      else voice.onFinal(request)
      if (mode === 'ordinary') {
        assert.ok(!guest.json().some((m) => m.type === 'ended'))
        guest.deliver({ type: 'end' })
      }
      assert.equal((await sink.done).endReason, mode === 'ordinary' ? 'guest_ended' : 'needs_human')
    } finally {
      await manager.close()
    }
  }
})

test('a configured case call uses the native Gemini audio model without a second speech provider', () => {
  const defaults = configFromEnv({GEMINI_API_KEY:'fixture'})
  assert.equal(defaults.realtime?.model, 'gemini-3.8-live')
  assert.equal(defaults.gradium, undefined)
  assert.equal(configFromEnv({GEMINI_API_KEY:'fixture',GEMINI_LIVE_ENABLED:'0'}).realtime, undefined)
  assert.equal(configFromEnv({}).realtime, undefined)
})

test('the provider receives the marked image before a pointing prompt and stale highlights cannot be applied', { timeout: 6000 }, async t => {
  const { WebSocket, WebSocketServer } = await import('ws')
  const { once } = await import('node:events')
  const { geminiConversation } = await import('../src/brain/conversation.ts')
  const upstream = new WebSocketServer({ host:'127.0.0.1', port:0 })
  await once(upstream, 'listening')
  t.after(() => upstream.close())
  const addr = upstream.address()
  assert.ok(addr && typeof addr === 'object')
  const openConversation = geminiConversation({apiKey:'unused',model:'fixture'}, () => new WebSocket('ws://127.0.0.1:' + addr.port))
  const {manager} = makeManager({openConversation})
  t.after(() => manager.close())
  const connection = once(upstream, 'connection')
  const {sessionToken} = await manager.create(drippingTapBrief())
  const guest = new FakeSocket()
  manager.attach(sessionToken, guest)
  guest.deliver({type:'hello',sessionToken,consent:{recording:false,geminiLive:true},capabilities:{microphone:true,camera:true}})
  const [server] = await connection as [InstanceType<typeof WebSocket>]
  const frames: string[] = []
  let notify!: (frameId: number) => void
  const pointed = new Promise<number>(resolve => { notify = resolve })
  let ack!: (accepted: boolean) => void
  let setupPayload: Record<string, unknown> | undefined
  server.on('message', raw => {
    const msg = JSON.parse(raw.toString())
    if (msg.setup) {
      setupPayload = msg.setup
      server.send(JSON.stringify({setupComplete:{}}))
    }
    if (msg.realtimeInput?.video) frames.push(msg.realtimeInput.video.data)
    const text = msg.clientContent?.turns?.[0]?.parts?.[0]?.text ?? ''
    const point = /Use frame number (\d+) for a highlight/.exec(text)
    if (point) notify(Number(point[1]))
    if (msg.toolResponse) ack(msg.toolResponse.functionResponses[0].response.accepted)
  })
  await guest.waitFor('state', msg => msg.state.phase === 'listening')
  assert.deepEqual(setupPayload?.contextWindowCompression, { slidingWindow: {} })
  guest.deliver({type:'camera',on:true})
  const frame = { width:80, height:80, ts:101, jpegBase64:TINY_JPEG_B64 }
  guest.deliver({type:'frame',...frame})
  const marked = Buffer.from([255,216,255,1,2,3,255,217]).toString('base64')
  guest.deliver({type:'point', mode:'point',source:'pointer',x:0.3,y:0.4,...frame,ts:202,jpegBase64:marked})
  guest.deliver({type:'frame',...frame,ts:303})
  const id = await pointed
  assert.deepEqual(frames, [TINY_JPEG_B64, marked])
  async function highlight() {
    const replied = new Promise<boolean>(resolve => { ack = resolve })
    server.send(JSON.stringify({toolCall:{functionCalls:[{id:'p',name:'highlight',args:{
      frameId:id, label:'indicator', box:{x:0.1,y:0.1,w:0.2,h:0.2},
    }}]}}))
    return replied
  }
  assert.equal(await highlight(), true)
  assert.equal((await guest.waitFor('highlight')).frameTs, 202)
  guest.deliver({type:'camera',on:false})
  assert.equal(await highlight(), false)
})

test('telephone profile keeps duplex PCM on the bridge and shares local words with the audio-only provider', {timeout:6000}, async t => {
  const { once } = await import('node:events')
  const { WebSocket, WebSocketServer } = await import('ws')
  const { geminiConversation } = await import('../src/brain/conversation.ts')
  const { FakeRoom } = await import('../dev/fake-room.ts')
  const upstream = new WebSocketServer({host:'127.0.0.1',port:0})
  await once(upstream,'listening')
  t.after(() => upstream.close())
  const addr = upstream.address()
  assert.ok(addr && typeof addr === 'object')
  const room = new FakeRoom()
  const callerWords = 'The tap is still dripping.'
  const replyWords = 'I can help with the tap.'
  const fallbackWords = 'Please show me the exact fitting.'
  let spoken = replyWords
  const synthesized: string[] = []
  let localAudio: Uint8Array | undefined
  let voice!: VoiceInHandlers
  const openConversation = geminiConversation({apiKey:'fixture',model:'fixture'}, () => new WebSocket('ws://127.0.0.1:'+addr.port),
    async pcm => {
      assert.equal(pcm.toString('base64'), 'AwAEAA==')
      return spoken
    })
  const {manager,sink} = makeManager({room,openConversation, voiceOut: {
    name: 'fixture-tts', sampleRate: 24_000,
    speak(text, _opts, send) {
      synthesized.push(text)
      send(Buffer.from([5, 0, 6, 0]))
      return { done: Promise.resolve(), cancel() {} }
    },
  }, voiceIn: { name: 'fixture', open(_ctx, handlers) {
    voice = handlers
    return { push(pcm) { localAudio = pcm }, endTurn() {}, close() {} }
  } }})
  t.after(() => manager.close())
  const connected = once(upstream,'connection')
  const brief = { ...drippingTapBrief(), category: 'cleanliness', reference: [
    { mediaRef: 'cleaning-fixture', room: 'comparison-fixture-room', cleaningComparisonApproved: true as const },
  ] }
  sink.canReviewCompletedWork = () => true
  const {sessionToken,sessionId} = await manager.create(brief,{audioOnly:true})
  const guest = new FakeSocket()
  assert.ok(manager.attach(sessionToken,guest))
  guest.deliver({type:'hello',sessionToken,consent:{recording:true,geminiLive:true},capabilities:{microphone:true,camera:true}})
  guest.deliver({type:'audio_format',encoding:'pcm16',sampleRate:16000,channels:1})
  const [provider] = await connected as [import('ws').WebSocket]
  const packet = async () => JSON.parse(String((await once(provider,'message'))[0]))
  const setup = (await packet()).setup
  assert.match(setup.systemInstruction.parts[0].text,/audio-only call/i)
  assert.match(setup.systemInstruction.parts[0].text, /reliable answer.*safe steps.*needs_human/i)
  const names = setup.tools.flatMap((group:{functionDeclarations:{name:string}[]}) => group.functionDeclarations.map(f=>f.name))
  assert.ok(names.includes('finish'))
  assert.ok(!names.some((n:string) => /camera|still|clip|highlight|guide|compare_cleanliness/.test(n)))
  assert.doesNotMatch(JSON.stringify(setup), /comparison-fixture-room|Approved reference slots|before-work photo/i)
  provider.send(JSON.stringify({setupComplete:{}}))
  const opening = await packet()
  assert.match(opening.clientContent.turns[0].parts[0].text, /incoming telephone call/i)
  assert.doesNotMatch(opening.clientContent.turns[0].parts[0].text, /camera|recording consent|wanted evidence/i)
  guest.deliver({type:'camera',on:true})
  guest.deliver({type:'frame',width:80,height:80,ts:1,jpegBase64:TINY_JPEG_B64})
  guest.deliver(new Uint8Array([1,0,2,0]))
  assert.deepEqual(localAudio, new Uint8Array([1,0,2,0]))
  const flushed = guest.waitFor('audio_flush')
  provider.send(JSON.stringify({serverContent:{modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm;rate=24000',data:'AwAEAA=='}}]}}}))
  provider.send(JSON.stringify({serverContent:{interrupted:true}}))
  await flushed
  assert.ok(!guest.sent.some(data => data instanceof Uint8Array))
  const guestTurn = packet()
  voice.onFinal(callerWords)
  assert.equal((await guestTurn).clientContent.turns[0].parts[0].text, callerWords)
  assert.deepEqual(await guest.waitFor('caption', msg => msg.speaker === 'guest'),
    {type:'caption',speaker:'guest',text:callerWords,final:true})
  provider.send(JSON.stringify({serverContent:{
    outputTranscription: { text: replyWords, finished: true },
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AwAEAA==' } }] },
    turnComplete: true,
  }}))
  await guest.waitFor('caption', msg => msg.speaker === 'assistant')
  assert.ok(guest.sent.some(data => data instanceof Uint8Array && Buffer.from(data).toString('base64') === 'AwAEAA=='))
  spoken = 'We can offer you another night for €50.'
  provider.send(JSON.stringify({serverContent:{
    outputTranscription: { text: fallbackWords, finished: true },
    modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AwAEAA==' } }] },
    turnComplete: true,
  }}))
  await guest.waitFor('caption', msg => msg.text === fallbackWords)
  assert.deepEqual(synthesized, [fallbackWords])
  assert.ok(guest.sent.some(data => data instanceof Uint8Array && Buffer.from(data).toString('base64') === 'BQAGAA=='))
  assert.equal(guest.sent.filter(data => data instanceof Uint8Array && Buffer.from(data).toString('base64') === 'AwAEAA==').length, 1)
  assert.ok(!guest.json().some(message => message.type === 'ended'))
  provider.send(JSON.stringify({toolCall:{functionCalls:[{id:'picture',name:'capture_still',args:{label:'test'}}]}}))
  assert.equal((await packet()).toolResponse.functionResponses[0].response.accepted,false)
  const state = manager.status(sessionId)
  assert.equal(state?.consent,false)
  assert.equal(state?.cameraOn,false)
  assert.deepEqual(room.calls,[])
  assert.ok(!guest.json().some(m=>m.type==='room' || m.type==='capture'))
  // The assistant can ask for reception on its own after the caller reports an unresolved issue.
  provider.send(JSON.stringify({toolCall:{functionCalls:[{id:'reception',name:'finish',
    args:{summary:['The tap still drips after the available checks.'],reason:'needs_human'}}]}}))
  const result = await sink.done
  assert.equal(result.endReason,'needs_human')
  assert.deepEqual(result.stills,[])
  assert.deepEqual(result.clips,[])
  assert.deepEqual(result.transcript,[])
  assert.deepEqual(result.missingEvidence,[])
  assert.deepEqual(sink.media,[])
})

test('a silent scene change waits for speech and cue cooldown and uses the newest frame once', async t => {
  const { EventEmitter } = await import('node:events')
  const { WebSocket } = await import('ws')
  const { geminiConversation } = await import('../src/brain/conversation.ts')
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() })
  const cues: number[] = []
  const visualPrompts: string[] = []
  let silentAck = false
  const provider = Object.assign(new EventEmitter(), {
    readyState: WebSocket.OPEN, bufferedAmount: 0, close() {},
    send(raw: string) {
      const message = JSON.parse(raw)
      const parts = message.clientContent?.turns?.[0].parts
      const prompt = parts?.[0].text ?? ''
      const cue = /^Look at frame (\d+)/.exec(prompt)
      if (cue) {
        cues.push(Number(cue[1]))
        visualPrompts.push(prompt)
        assert.deepEqual(parts[1].inlineData,{mimeType:'image/jpeg',data:TINY_JPEG_B64})
      }
      if (message.toolResponse?.functionResponses[0]?.scheduling === 'SILENT') silentAck = true
    },
  })
  let verifyGreeting!: (text: string) => void
  const greetingCheck = new Promise<string>(resolve => { verifyGreeting = resolve })
  const greeting = 'The tap is still dripping.'
  const openConversation = geminiConversation({ apiKey: 'unused', model: 'gemini-3.8-live' },
    () => provider as unknown as InstanceType<typeof WebSocket>, async () => greetingCheck)
  let voice!: VoiceInHandlers
  const { manager } = makeManager({ openConversation, voiceIn: { name: 'fixture', open(_ctx, handlers) {
    voice = handlers
    return { push() {}, endTurn() {}, close() {} }
  } } })
  t.after(() => manager.close())
  const { sessionToken } = await manager.create(drippingTapBrief())
  const guest = new FakeSocket()
  manager.attach(sessionToken, guest)
  guest.deliver({ type:'hello', sessionToken, consent:{recording:false, geminiLive:true}, capabilities:{microphone:true, camera:true} })
  provider.emit('open')
  const message = (data: unknown) => provider.emit('message', JSON.stringify(data))
  message({ setupComplete: {} })
  guest.deliver({ type: 'camera', on: true })
  const frame = (sceneChanged: boolean) => guest.deliver({
    type:'frame', width:80, height:80, ts:Date.now(), jpegBase64:TINY_JPEG_B64, sceneChanged,
  })
  frame(true)
  t.mock.timers.tick(1000)
  frame(false)
  // A pending greeting must keep its turn even before the first PCM packet arrives.
  assert.deepEqual(cues, [])
  message({ serverContent:{
    outputTranscription: { text: greeting },
    modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm;rate=24000', data:'AQI='}}]},
  } })
  message({ serverContent:{turnComplete:true} })
  t.mock.timers.tick(700)
  assert.deepEqual(cues, [])
  assert.ok(!guest.sent.some(item => item instanceof Uint8Array))
  verifyGreeting(greeting)
  await setImmediate()
  assert.ok(guest.sent.some(item => item instanceof Uint8Array))
  t.mock.timers.tick(700)
  assert.deepEqual(cues, [2])
  message({ serverContent:{turnComplete:true} })

  t.mock.timers.tick(1000)
  frame(true)
  t.mock.timers.tick(2500)
  voice.onSpeechStart()
  message({ serverContent:{turnComplete:true} })
  frame(false)
  t.mock.timers.tick(1000)
  assert.deepEqual(cues, [2])
  t.mock.timers.tick(1000)
  assert.deepEqual(cues, [2, 4])

  message({ serverContent:{modelTurn:{parts:[{inlineData:{mimeType:'audio/pcm;rate=24000', data:'AQI='}}]}} })
  frame(true)
  t.mock.timers.tick(5500)
  message({ serverContent:{turnComplete:true} })
  t.mock.timers.tick(800)
  assert.deepEqual(cues, [2, 4])
  frame(false)
  t.mock.timers.tick(800)
  assert.deepEqual(cues, [2, 4, 6])

  frame(true)
  guest.deliver({type:'camera', on:false})
  // Switching the camera off interrupts the outstanding observation with its own turn.
  message({serverContent:{interrupted:true}})
  message({serverContent:{turnComplete:true}})
  t.mock.timers.tick(5000)
  assert.deepEqual(cues, [2, 4, 6])

  // Camera motion can keep a fresh preview queued continuously. Respect speech even before
  // transcription arrives, and keep the last change while a slow visual reply is in flight.
  guest.deliver({type:'camera', on:true})
  message({voiceActivity:{voiceActivityType:'ACTIVITY_START'}})
  frame(false)
  const move = (ticks: number) => {
    for (let n=0; n<ticks; n++) { t.mock.timers.tick(250); frame(true) }
  }
  move(24)
  assert.equal(cues.length,3)
  message({voiceActivity:{voiceActivityType:'ACTIVITY_END'}})
  move(12)
  assert.equal(cues.length,3)
  message({serverContent:{turnComplete:true}})
  move(4)
  assert.equal(cues.length,4)
  assert.match(visualPrompts.at(-1)!,/turned the camera on/)
  move(64)
  assert.equal(cues.length,4)
  message({toolCall:{functionCalls:[{id:'quiet-1',name:'wait',args:{}}]}})
  assert.equal(silentAck,true)
  move(6)
  assert.equal(cues.length,4)
  message({serverContent:{turnComplete:true}})
  move(6)
  assert.equal(cues.length,5)
  assert.match(visualPrompts.at(-1)!,/new value/)
})
