import assert from 'node:assert/strict'
import { test } from 'node:test'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import type { OpenConversation } from '../src/brain/conversation.ts'
import { configFromEnv } from '../src/config.ts'
import { FakeSocket, hello, makeManager, TINY_JPEG_B64 } from './helpers.ts'

test('Web and linked WhatsApp calls require consent before starting the case provider and stop it on disconnect or revocation', async () => {
  const calls: { callbacks: Parameters<OpenConversation>[1]; frames: string[]; audio: number[]; closed: boolean }[] = []
  const openConversation: OpenConversation = (_brief, callbacks) => {
    const call = { callbacks, frames: [] as string[], audio: [] as number[], closed: false }
    calls.push(call)
    queueMicrotask(callbacks.ready)
    return {
      audio(pcm) { call.audio.push(pcm.byteLength) }, frame(jpeg) { call.frames.push(jpeg) },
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
    assert.deepEqual(c.audio, [160])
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

test('a configured case call uses the native Gemini audio model without a second speech provider', () => {
  const defaults = configFromEnv({GEMINI_API_KEY:'fixture'})
  assert.equal(defaults.realtime?.model, 'gemini-3.8-live')
  assert.equal(defaults.gradium, undefined)
  assert.equal(configFromEnv({GEMINI_API_KEY:'fixture',GEMINI_LIVE_ENABLED:'0'}).realtime, undefined)
  assert.equal(configFromEnv({}).realtime, undefined)
})
