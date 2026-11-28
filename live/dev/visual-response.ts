/**
 * Opt-in end-to-end probe. Requires ffmpeg, GEMINI_API_KEY and GRADIUM_API_KEY.
 * node --env-file-if-exists=../.env dev/visual-response.ts
 * No microphone input, recordings, real bookings, guest names or guest images.
 */
import { execFileSync } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { configFromEnv, createLiveInspection, silentLogger } from '../src/index.ts'
import { createGradiumVoiceOut } from '../src/voice/gradium.ts'
import type { LiveSessionBrief, VoiceOut } from '../src/types.ts'
import { FakeSocket, hello, memorySink } from '../test/helpers.ts'

type Colour = 'blue' | 'red'
function panel(colour: Colour): string {
  const rgb = colour === 'red' ? '0xEE1616' : '0x2233FF'
  return execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0xDDDDDD:s=640x400',
    '-vf', 'drawbox=x=100:y=70:w=440:h=260:color=' + rgb + ':t=fill', '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1']).toString('base64')
}

const images = { blue: panel('blue'), red: panel('red') }
const config = configFromEnv(process.env)
if (config.brain !== 'gemini' || config.voice !== 'gradium' || !config.gemini || !config.gradium) throw new Error('Configure the real Gemini and Gradium adapters to measure first audio.')
const brief: LiveSessionBrief = {
  caseRef: 'generated-indicator-test', language: 'en', category: 'appliance', trigger: 'guest_called',
  openPoints: ['Read the first visible indicator colour aloud, then watch silently for a different colour and name it aloud when it appears.'],
  wantedFacts: [
    {key: 'initial_light', type: 'enum', options: ['red','blue','green','amber','other'], description: 'The first visible colour. The guest will silently demonstrate a change after this.'},
    {key: 'changed_light', type: 'enum', options: ['red','blue','green','amber','other'], description: 'The second visible colour, only once the light has actually changed. The first view does not establish this.'},
  ],
  knownFacts: [], selfHelp: [], wantedEvidence: [], reference: [], limits: {maxSeconds: 100, maxStills: 0, maxClipSeconds: 5},
}
interface Trial { colour: Colour; start: number; heard: (ms: number) => void }
let active: Trial | undefined
const output = createGradiumVoiceOut(config.gradium, silentLogger)
const voiceOut: VoiceOut = { ...output, speak(text, opts, play) {
  const trial = active
  const namesVisibleColour = trial && new RegExp('\\b'+trial.colour+'\\b','i').test(text)
  let firstAudio: number | undefined
  const stream = output.speak(text, opts, pcm => {
    play(pcm)
    if (trial && namesVisibleColour && firstAudio === undefined && pcm.some(n => n !== 0)) {
      firstAudio = Math.round(performance.now() - trial.start)
    }
  })
  void stream.done.then(() => { if (trial === active && trial && firstAudio !== undefined) trial.heard(firstAudio) }, () => {})
  return stream
} }
const service = createLiveInspection({config, sink: memorySink(), voiceOut, logger: silentLogger})
try {
  const {sessionToken} = await service.create(brief)
  const socket = new FakeSocket()
  service.attach(sessionToken, socket)
  socket.deliver(hello(sessionToken, false))
  await socket.waitFor('caption', m => m.speaker === 'assistant', 18_000)
  await sleep(3300)
  socket.deliver({type: 'camera', on: true})
  for (const colour of ['blue', 'red'] as const) {
    const send = (sceneChanged: boolean) => socket.deliver({type: 'frame', ts: Date.now(), width: 640, height: 400, jpegBase64: images[colour], sceneChanged})
    let timeout!: ReturnType<typeof setTimeout>
    const result = new Promise<number>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('No audible identification of the '+colour+' panel within 18 seconds.')), 18_000)
      active = {colour, start: performance.now(), heard: resolve}
    })
    send(true)
    const heartbeat = setInterval(() => send(false), 1200)
    try {
      console.log(JSON.stringify({scene: colour, model: config.gemini.visualModel ?? config.gemini.model, firstAudioMs: await result}))
    } finally {
      active = undefined
      clearTimeout(timeout)
      clearInterval(heartbeat)
    }
    await sleep(500)
  }
} finally { await service.close() }
