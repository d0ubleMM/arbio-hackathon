import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket, WebSocketServer } from 'ws'
import { drippingTapBrief } from '../dev/sample-brief.ts'
import { geminiConversation } from '../src/brain/conversation.ts'
import { FakeSocket, makeManager, TINY_JPEG_B64 } from './helpers.ts'

for (const scenario of ['step in progress', 'open evidence and fact', 'step and first fact answered', 'camera switched off'] as const) {
  test('camera observation on the case call: ' + scenario, { timeout: 6000 }, async () => {
    const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(upstream, 'listening')
    const address = upstream.address()
    assert.ok(address && typeof address === 'object')
    const openConversation = geminiConversation({ apiKey: 'unused', model: 'fixture' },
      () => new WebSocket('ws://127.0.0.1:' + address.port))
    const { manager } = makeManager({ openConversation })
    const brief = drippingTapBrief('de')
    const successCheck = 'Zehn Sekunden lang fällt kein Tropfen aus dem Auslauf.'
    brief.selfHelp[0]!.successCheck = successCheck
    brief.wantedEvidence = [{
      id: 'tap_closeup', kind: 'still', required: true, description: 'Nahaufnahme von Griff und Auslauf',
    }]
    brief.wantedFacts = [{ key: 'water_on_floor', type: 'boolean', description: 'Steht Wasser auf dem Boden?' }]
    const previousFact = 'Tropft es noch am Auslauf?'
    if (scenario === 'step and first fact answered')
      brief.wantedFacts.unshift({ key: 'still_dripping', type: 'boolean', description: previousFact })
    brief.openPoints = []
    try {
      const connected = once(upstream, 'connection')
      const { sessionToken } = await manager.create(brief)
      const guest = new FakeSocket()
      assert.ok(manager.attach(sessionToken, guest))
      guest.deliver({
        type: 'hello', sessionToken, consent: { recording: true, geminiLive: true },
        capabilities: { microphone: true, camera: true },
      })
      const [provider] = await connected as [WebSocket]
      const received = new EventEmitter()
      const imageSeen = once(received, 'image')
      const observation = once(received, 'observation')
      const prompts: string[] = []
      const frames: string[] = []
      provider.on('message', raw => {
        const message = JSON.parse(raw.toString())
        if (message.setup) provider.send(JSON.stringify({ setupComplete: {} }))
        for (const ack of message.toolResponse?.functionResponses ?? [])
          received.emit(ack.id, ack.response.accepted)
        if (message.realtimeInput?.video) {
          frames.push(message.realtimeInput.video.data)
          received.emit('image')
        }
        const text: string | undefined = message.clientContent?.turns?.[0]?.parts?.[0]?.text
        if (!text || !frames.length || text === 'The guest turned the camera off.') return
        prompts.push(text)
        received.emit('observation', text)
      })
      await guest.waitFor('state', event => event.state.phase === 'listening')
      async function callTool(name: string, args: Record<string, unknown>) {
        const acknowledged = once(received, name)
        provider.send(JSON.stringify({ toolCall: { functionCalls: [{ id: name, name, args }] } }))
        assert.deepEqual(await acknowledged, [true])
      }
      if (scenario === 'step in progress' || scenario === 'step and first fact answered') {
        await callTool('instruct_step', { stepId: 'close_fully' })
        await guest.waitFor('instruction', event => event.stepId === 'close_fully')
      }
      if (scenario === 'step and first fact answered') {
        await callTool('report_step_result', { stepId: 'close_fully', worked: 'no', observation: 'Es tropft weiter.' })
        await callTool('report_fact', { key: 'still_dripping', value: 'true', confidence: 0.95 })
      }
      const frame = { type: 'frame', width: 80, height: 80, ts: 101, jpegBase64: TINY_JPEG_B64 } as const
      guest.deliver({ type: 'camera', on: true })
      guest.deliver(frame)
      await imageSeen
      if (scenario === 'camera switched off') {
        guest.deliver({ type: 'camera', on: false })
        guest.deliver({ ...frame, ts: 202 })
        await delay(1000)
        assert.deepEqual(prompts, [])
      } else {
        const [text] = await observation as [string]
        if (scenario === 'step in progress') {
          assert.ok(text.includes(successCheck), text)
        } else {
          assert.match(text, /tap_closeup|Nahaufnahme von Griff und Auslauf/)
          assert.match(text, /water_on_floor|Steht Wasser auf dem Boden/)
          if (scenario === 'step and first fact answered') {
            assert.ok(!text.includes(successCheck), text)
            assert.ok(!text.includes(previousFact) && !text.includes('still_dripping'), text)
          }
        }
        await delay(100)
        assert.deepEqual(prompts, [text])
      }
      assert.deepEqual(frames, [TINY_JPEG_B64])
    } finally {
      await manager.close()
      for (const client of upstream.clients) client.terminate()
      await new Promise<void>(resolve => upstream.close(() => resolve()))
    }
  })
}
