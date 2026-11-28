/**
 * Measures the real adapters once per stage (keys from ../.env through configFromEnv; nothing is printed but
 * timings and short model outputs of a synthetic brief, which holds no personal data):
 *   node --env-file-if-exists=../.env dev/latency.ts [photo.jpg] [rounds]
 *
 * - Gradium TTS: time to first audio and total, for one sentence at 24 kHz (device) and 16 kHz (media room).
 * - Gradium STT: real speech (made by Gradium TTS at 16 kHz) streamed in real time, then silence;
 *   time from the end of speech to the final text (end of turn), and to the first partial.
 * - Gemini brain: decide() for the opening and for one guest sentence.
 * - Gemini box: locateBox() on a photo.
 */
import { readFileSync } from 'node:fs'
import { configFromEnv, consoleLogger } from '../src/index.ts'
import { createGeminiBrain, locateBox } from '../src/brain/gemini.ts'
import { createGradiumVoiceIn, createGradiumVoiceOut } from '../src/voice/gradium.ts'
import { drippingTapBrief } from './sample-brief.ts'
import type { BrainContext, BrainEvent } from '../src/types.ts'

const photo = process.argv[2]
const rounds = Number(process.argv[3] ?? 3)
const cfg = configFromEnv(process.env)
const log = consoleLogger('latency')
if (!cfg.gemini || !cfg.gradium) {
  console.log(`missing keys: gemini ${cfg.gemini ? 'ok' : 'missing'}, gradium ${cfg.gradium ? 'ok' : 'missing'}`)
  process.exit(1)
}
console.log(`models: brain ${cfg.gemini.model}, box ${cfg.gemini.boxModel}, thinking ${cfg.gemini.thinkingLevel}; tts ${cfg.gradium.ttsModel}`)

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b)
  return s[Math.floor(s.length / 2)]!
}
const fmt = (xs: number[]) => `median ${median(xs)} ms (${xs.join(', ')})`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ---- TTS --------------------------------------------------------------------------------------
const voiceOut = createGradiumVoiceOut(cfg.gradium, log)
async function speak(text: string, sampleRate: number): Promise<{ first: number; total: number; pcm: Uint8Array }> {
  const t0 = performance.now()
  let first = -1
  const chunks: Uint8Array[] = []
  const s = voiceOut.speak(text, { language: 'de', sampleRate }, (pcm) => {
    if (first < 0) first = performance.now() - t0
    chunks.push(pcm)
  })
  await s.done
  const size = chunks.reduce((n, c) => n + c.byteLength, 0)
  const pcm = new Uint8Array(size)
  let o = 0
  for (const c of chunks) {
    pcm.set(c, o)
    o += c.byteLength
  }
  return { first: Math.round(first), total: Math.round(performance.now() - t0), pcm }
}

const sentence = 'Alles klar. Halte die Kamera bitte direkt auf den Wasserhahn, ich schaue mir das an.'
for (const rate of [24000, 16000]) {
  const first: number[] = []
  const total: number[] = []
  for (let i = 0; i < rounds; i++) {
    const r = await speak(sentence, rate)
    first.push(r.first)
    total.push(r.total)
  }
  console.log(`TTS ${rate / 1000} kHz first audio: ${fmt(first)}; whole sentence: ${fmt(total)}`)
}

// ---- STT --------------------------------------------------------------------------------------
const guestSpeech = (await speak('Der Wasserhahn im Bad tropft die ganze Zeit, auch wenn er zu ist.', 16000)).pcm
const voiceIn = createGradiumVoiceIn(cfg.gradium, log)
const endToFinal: number[] = []
const toPartial: number[] = []
const texts: string[] = []
for (let i = 0; i < rounds; i++) {
  let speechEnd = 0
  let t0 = 0
  let partial = -1
  const final = new Promise<string>((resolve, reject) => {
    const session = voiceIn.open(
      { language: 'de', category: 'plumbing_leak' },
      {
        onSpeechStart() {},
        onPartial() {
          if (partial < 0) partial = performance.now() - t0
        },
        onFinal: (text) => {
          session.close()
          resolve(text)
        },
        onError: reject,
      },
    )
    void (async () => {
      await sleep(300) // connection setup
      t0 = performance.now()
      const chunk = 16000 * 2 * 0.08 // 80 ms
      for (let o = 0; o < guestSpeech.byteLength; o += chunk) {
        session.push(guestSpeech.subarray(o, Math.min(o + chunk, guestSpeech.byteLength)))
        await sleep(80)
      }
      speechEnd = performance.now()
      for (let k = 0; k < 40; k++) {
        session.push(new Uint8Array(chunk))
        await sleep(80)
      }
    })()
  })
  const text = await Promise.race([final, sleep(8000).then(() => '(no final text within 3 s of silence)')])
  endToFinal.push(Math.round(performance.now() - speechEnd))
  toPartial.push(Math.round(partial))
  texts.push(text)
}
console.log(`STT end of speech -> final text: ${fmt(endToFinal)}; first partial after speech start: ${fmt(toPartial)}`)
console.log(`STT text: ${texts[0]}`)

// ---- Brain ------------------------------------------------------------------------------------
const brief = drippingTapBrief('de')
const brain = createGeminiBrain(brief, cfg.gemini, log)
const ctx = (history: BrainContext['history']): BrainContext => ({
  brief,
  state: { phase: 'listening', cameraRequested: false, cameraOn: false, recording: false, evidence: brief.wantedEvidence.map((e) => ({ id: e.id, description: e.description, done: false })), steps: [], secondsLeft: brief.limits.maxSeconds },
  facts: [],
  instructedSteps: [],
  stepResults: [],
  capturedEvidence: [],
  stillsTaken: 0,
  clipActive: false,
  choices: null,
  history,
  frame: null,
  elapsedSeconds: 5,
  secondsLeft: brief.limits.maxSeconds - 5,
  recordingConsent: true,
})
async function decide(ev: BrainEvent, history: BrainContext['history']) {
  const t0 = performance.now()
  const calls = await brain.decide(ev, ctx(history), new AbortController().signal, () => {})
  return { ms: Math.round(performance.now() - t0), calls }
}
const startMs: number[] = []
const uttMs: number[] = []
let sample = ''
for (let i = 0; i < rounds; i++) {
  const a = await decide({ kind: 'start' }, [])
  startMs.push(a.ms)
  const b = await decide({ kind: 'utterance', text: 'Der Wasserhahn im Bad tropft die ganze Zeit.' }, [
    { role: 'assistant', text: 'Hallo, ich bin der digitale Assistent deiner Unterkunft. Was ist passiert?' },
    { role: 'guest', text: 'Der Wasserhahn im Bad tropft die ganze Zeit.' },
  ])
  uttMs.push(b.ms)
  if (!sample) sample = JSON.stringify(b.calls).slice(0, 300)
}
console.log(`Brain opening: ${fmt(startMs)}; brain after a guest sentence: ${fmt(uttMs)}`)
console.log(`Brain tool calls (sample): ${sample}`)

// ---- Box --------------------------------------------------------------------------------------
if (photo) {
  const jpeg = readFileSync(photo).toString('base64')
  const boxMs: number[] = []
  let box = ''
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now()
    const b = await locateBox(cfg.gemini, jpeg, 'the tap (faucet) that is dripping', new AbortController().signal)
    boxMs.push(Math.round(performance.now() - t0))
    box = JSON.stringify(b)
  }
  console.log(`Box call: ${fmt(boxMs)}; box ${box}`)
}
voiceOut.close?.()
process.exit(0)
