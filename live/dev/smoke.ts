/**
 * Smoke test against a running dev harness over a real WebSocket: plays the dripping-tap scenario as a fake phone.
 *   node dev/smoke.ts [http://localhost:8796]
 */
import WebSocket from 'ws'

const base = process.argv[2] ?? 'http://localhost:8796'
const wsUrl = base.replace(/^http/, 'ws') + '/live/ws'
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, 0xff, 0xd9]).toString('base64')

// 1) a foreign origin must be refused
await new Promise<void>((resolve) => {
  const bad = new WebSocket(wsUrl, { origin: 'https://evil.example' })
  bad.on('unexpected-response', (_req, res) => {
    console.log(`foreign origin -> HTTP ${res.statusCode}`)
    resolve()
  })
  bad.on('open', () => {
    console.log('foreign origin -> OPEN (bad!)')
    bad.close()
    resolve()
  })
  bad.on('error', () => resolve())
})

const session = await (await fetch(`${base}/dev/session?lang=de`, { method: 'POST' })).json()
const ws = new WebSocket(wsUrl, { origin: base })
const t0 = Date.now()
const stamp = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`
let frames: ReturnType<typeof setInterval> | null = null
let ts = 1
let audioBytes = 0
const send = (m: unknown) => ws.send(JSON.stringify(m))

ws.on('open', () => {
  send({ type: 'hello', sessionToken: session.sessionToken, consent: { recording: true, geminiLive: true }, capabilities: { camera: true, microphone: true } })
  send({ type: 'audio_format', encoding: 'pcm16', sampleRate: 16000, channels: 1 })
})
ws.on('message', (data, isBinary) => {
  if (isBinary) {
    audioBytes += (data as Buffer).byteLength
    return
  }
  const m = JSON.parse(data.toString())
  if (m.type === 'state') return
  const brief = m.type === 'caption' ? `${m.speaker}: ${m.text}` : JSON.stringify(m).slice(0, 110)
  console.log(stamp(), m.type, brief)
  if (m.type === 'caption' && m.speaker === 'assistant' && /Was ist passiert/.test(m.text)) send({ type: 'text', text: 'Der Wasserhahn im Bad tropft dauernd.' })
  if (m.type === 'caption' && m.speaker === 'assistant' && /Kamera einschalten/.test(m.text) && !frames) {
    send({ type: 'camera', on: true })
    frames = setInterval(() => send({ type: 'frame', ts: ts++, width: 640, height: 480, jpegBase64: JPEG }), 1000)
  }
  if (m.type === 'capture' && m.kind === 'still') send({ type: 'still', captureId: m.captureId, width: 1920, height: 1080, jpegBase64: JPEG })
  if (m.type === 'capture' && m.kind === 'clip_stop') send({ type: 'clip', captureId: m.captureId, mime: 'video/webm', durationMs: 4000, dataBase64: Buffer.from('webm').toString('base64') })
  if (m.type === 'choices') setTimeout(() => send({ type: 'choice', id: m.choices.some((c: { id: string }) => c.id === 'no') ? 'no' : m.choices[0].id }), 300)
  if (m.type === 'ended') {
    if (frames) clearInterval(frames)
    console.log(stamp(), `assistant audio received: ${audioBytes} bytes`)
    setTimeout(() => process.exit(0), 300)
  }
})
ws.on('close', (code) => console.log(stamp(), 'closed', code))
setTimeout(() => {
  console.log('smoke test timed out')
  process.exit(1)
}, 120_000)
