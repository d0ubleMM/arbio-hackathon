import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { WebSocket, WebSocketServer } from 'ws'
import { boilerBrief } from '../dev/sample-brief.ts'
import { geminiConversation } from '../src/brain/conversation.ts'
import { FakeSocket, makeManager } from './helpers.ts'

for (const scope of ['building', 'unit']) {
  test('the actual provider setup and first turn use the ' + scope + ' heating scope', { timeout: 6000 }, async t => {
    const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await once(upstream, 'listening')
    const address = upstream.address()
    assert.ok(address && typeof address === 'object')
    t.after(() => upstream.close())
    const openConversation = geminiConversation({ apiKey: 'unused', model: 'fixture' },
      () => new WebSocket('ws://127.0.0.1:' + address.port))
    const { manager } = makeManager({ openConversation })
    t.after(() => manager.close())
    const brief = boilerBrief('de')
    brief.knownFacts = [{ key: 'heating.scope', value: scope }]
    if (scope === 'building') {
      brief.selfHelp = []
      brief.openPoints = []
      brief.wantedFacts = [{ key: 'heating.room_temperature_c', type: 'number', description: 'Room temperature' }]
      brief.wantedEvidence = [{ id: 'room_heating_control', kind: 'still', required: false, description: 'Room thermostat or radiator control' }]
    }
    const connection = once(upstream, 'connection')
    const session = await manager.create(brief)
    const guest = new FakeSocket()
    manager.attach(session.sessionToken, guest)
    guest.deliver({ type: 'hello', sessionToken: session.sessionToken, consent: { recording: false, geminiLive: true },
      capabilities: { camera: true, microphone: true } })
    const [provider] = await connection as [WebSocket]
    t.after(() => provider.terminate())
    const [setupRaw] = await once(provider, 'message')
    const system = JSON.parse(String(setupRaw)).setup.systemInstruction.parts[0].text
    const firstTurn = once(provider, 'message')
    provider.send(JSON.stringify({ setupComplete: {} }))
    const [turnRaw] = await firstTurn
    const turn = JSON.parse(String(turnRaw)).clientContent.turns[0].parts[0].text
    assert.ok(turn.includes('heating.scope="' + scope + '"'))
    if (scope === 'building') {
      assert.match(system, /only the room thermostat or a radiator/)
      assert.match(system, /Never ask the guest to find a boiler/)
      assert.doesNotMatch(turn, /type_plate|reset_once|pressure_gauge/)
    } else {
      assert.doesNotMatch(system, /operated centrally by the building/)
      assert.match(turn, /boiler|Therme/i)
    }
  })
}
