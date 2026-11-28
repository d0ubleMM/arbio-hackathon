import assert from 'node:assert/strict'
import { once } from 'node:events'
import test from 'node:test'
import { WebSocketServer } from 'ws'
import { createGradiumVoiceOut } from '../src/voice/gradium.ts'
import { silentLogger } from '../src/types.ts'

test('Gradium prepares an empty socket and claims it for exactly one utterance', { timeout: 3_000 }, async t => {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(server, 'listening')
  const address = server.address()
  if (typeof address === 'string' || !address) throw Error('Missing WebSocket port')
  const ttsUrl = 'ws://127.0.0.1:' + address.port
  const voice = createGradiumVoiceOut({
    apiKey: 'local-fixture', voiceId: '', ttsModel: 'default', sttUrl: ttsUrl, ttsUrl, turnHorizonIndex: 1, turnThreshold: .7,
  }, silentLogger)
  t.after(() => { voice.close?.(); for (const ws of server.clients) ws.terminate(); server.close() })
  let setup!: () => void
  const ready = new Promise<void>(resolve => { setup = resolve })
  const sessions: string[][] = []
  server.on('connection', ws => {
    const messages: string[] = []
    sessions.push(messages)
    ws.on('message', raw => {
      const m = JSON.parse(raw.toString())
      if (m.type === 'setup') { ws.send(JSON.stringify({type:'ready'})); setup() }
      if (m.type === 'text') messages.push(m.text)
      if (m.type === 'end_of_stream') {
        ws.send(JSON.stringify({type:'audio', audio:'Cgo='}))
        ws.send(JSON.stringify({type:'end_of_stream'}))
      }
    })
  })
  const opts = {language:'en'}
  voice.prepare?.(opts)
  voice.prepare?.(opts)
  await ready
  assert.deepEqual(sessions, [[]])
  const frames: number[] = []
  await voice.speak('The display is red.', opts, audio => frames.push(...audio)).done
  await voice.speak('Now it is green.', opts, audio => frames.push(...audio)).done
  assert.deepEqual(sessions, [['The display is red.'], ['Now it is green.']])
  assert.deepEqual(frames, [10,10,10,10])
})
