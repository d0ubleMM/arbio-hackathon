import { transcribeGuestLocally, speechLanguage, spokenWords, type LocalWhisperConfig, type LocalSpeechResult } from '../../../src/adapters/gradium/local-stt.ts'
import type { VoiceEmotionResult } from '../../../src/core/contracts/voice-emotion-types.ts'
import type { VoiceIn } from '../types.ts'

export type RecognizeGuestPcm = (pcm: Uint8Array, language?: string) => VoiceEmotionResult
type Transcribe = (config: LocalWhisperConfig, pcm: Buffer, language: string, options: {
  sampleRate: 16_000; signal: AbortSignal
}) => Promise<string | LocalSpeechResult>

const rate = 16_000
const frameBytes = 640 // 20 ms of mono PCM16, independent of the transport packet size.
const maximumFrames = 1_000
const finalSilenceFrames = 33
const minimumSpeechFrames = 7
const onsetFrames = 14
const preOnsetGapFrames = 6
const heldToneFrames = 75 // Keep up to 1.5 seconds of a stationary pitched candidate.
const minimumPower = 220 ** 2
const quietFloor = minimumPower / 4
const maxWorkers = 2
const maxQueued = 6
const maxQueuedPerSession = 2

export class LocalVoiceBusy extends Error {}
export class LocalVoiceUnclear extends Error {}

/** An inexpensive harmonic check at 4 kHz. Local maxima avoid treating low-frequency drift as voice. */
function pitchLag(samples: Float64Array): number | undefined {
  let previous = 0
  let beforePrevious = 0
  for (let lag = 6; lag <= 50; lag++) {
    let dot = 0
    let leftPower = 0
    let rightPower = 0
    for (let i = lag; i < samples.length; i++) {
      const left = samples[i - lag]!
      const right = samples[i]!
      dot += left * right
      leftPower += left ** 2
      rightPower += right ** 2
    }
    const correlation = dot / Math.sqrt(Math.max(1, leftPower * rightPower))
    if (lag >= 9 && previous >= 0.68 && previous > beforePrevious && previous >= correlation) return lag - 1
    beforePrevious = previous
    previous = correlation
  }
}

interface QueuedTurn {
  owner: symbol
  ready(): boolean
  run(): void
}

/** Voice detection determines turn boundaries. The WAV stays on this host and enters whisper.cpp on stdin. */
export function createLocalVoiceIn(
  config?: LocalWhisperConfig,
  transcribe: Transcribe = (selected, pcm, _hint, options) => transcribeGuestLocally(selected, pcm, options),
  recognize?: RecognizeGuestPcm,
): VoiceIn {
  let workers = 0
  const queue: QueuedTurn[] = []
  function drain() {
    while (workers < maxWorkers) {
      // A caller never overtakes their own older turn. Another caller can use the spare worker.
      const index = queue.findIndex(turn => turn.ready())
      if (index < 0) return
      queue.splice(index, 1)[0]!.run()
    }
  }

  return {
    name: config ? 'local-whisper' : 'unavailable',
    open({ language }, handlers) {
      const owner = Symbol()
      const samples = new Float64Array(frameBytes / 8)
      const partial = Buffer.alloc(frameBytes)
      let partialBytes = 0
      let speech = 0
      let silence = 0
      let noiseFloor = quietFloor
      let tonePower = 0
      let toneLag: number | undefined
      let toneFrames = 0
      let onsetLag: number | undefined
      let variedPitch = false
      let started = false
      let closed = false
      let chunks: Buffer[] = []
      let running: AbortController | undefined

      const onlyLongTone = () => toneFrames === speech && toneFrames > heldToneFrames

      function resetTurn() {
        chunks = []
        speech = silence = 0
        toneFrames = 0
        toneLag = undefined
        onsetLag = undefined
        variedPitch = false
        started = false
      }

      async function recognizeTurn(pcm: Buffer, announced: boolean) {
        const task = new AbortController()
        running = task
        workers++
        const analyze = (hint: string | undefined) => {
          try { return recognize?.(pcm, hint) } catch { return undefined }
        }
        try {
          let result: string | LocalSpeechResult | undefined
          if (config) {
            try { result = await transcribe(config, pcm, language, { sampleRate: rate, signal: task.signal }) } catch { /* handled below */ }
          } else await Promise.resolve()
          if (closed) return
          if (result === undefined) {
            if (!announced) return
            const emotion = analyze(language)
            if (emotion && (emotion.label === 'stressed' || emotion.label === 'upset') && emotion.confidence >= 0.75)
              handlers.onFinal('', emotion)
            handlers.onError(new Error('Local speech recognition unavailable'))
            return
          }
          const value = typeof result === 'string' ? { text: result } : result
          const text = spokenWords(value.text)
          if (text) {
            // A short, nearly steady signal can be speech or a transient. Keep playback intact
            // until Whisper has words when there was no convincing acoustic onset.
            if (!announced) handlers.onSpeechStart()
            if (!closed) handlers.onFinal(text, analyze(speechLanguage(language, value.detectedLanguage)))
          } else if (announced) handlers.onError(new LocalVoiceUnclear('Local speech was not understood'))
        } finally {
          running = undefined
          workers--
          drain()
        }
      }

      function endTurn(explicit = false) {
        const audio = chunks
        const heard = speech >= minimumSpeechFrames && (explicit || !onlyLongTone())
        const announced = started || explicit
        const announce = explicit && !started
        resetTurn()
        if (closed || !heard) return
        if (announce) handlers.onSpeechStart()
        if (closed) return
        if (queue.length >= maxQueued || queue.filter(turn => turn.owner === owner).length >= maxQueuedPerSession) {
          if (announced) handlers.onError(new LocalVoiceBusy('Local speech recognition busy'))
          return
        }
        const pcm = Buffer.concat(audio)
        queue.push({ owner, ready: () => !running, run: () => { void recognizeTurn(pcm, announced) } })
        drain()
      }

      function processFrame(pcm: Uint8Array) {
        const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
        let sum = 0
        let energy = 0
        for (let i = 0; i < samples.length; i++) {
          const sample = (view.getInt16(i * 8, true) + view.getInt16(i * 8 + 2, true) +
            view.getInt16(i * 8 + 4, true) + view.getInt16(i * 8 + 6, true)) / 4
          samples[i] = sample
          sum += sample
          energy += sample ** 2
        }
        const mean = sum / samples.length
        const power = energy / samples.length - mean ** 2
        const threshold = Math.max(minimumPower, noiseFloor * 3)
        if (power >= minimumPower) {
          for (let i = 0; i < samples.length; i++) samples[i] -= mean
        }
        const lag = power >= minimumPower ? pitchLag(samples) : undefined
        // Only unpitched frames train the broadband floor. Hold a stationary pitched candidate
        // in the bounded turn buffer in case the guest changes pitch or explicitly ends the turn.
        if (lag === undefined) noiseFloor = Math.max(quietFloor, noiseFloor + (power - noiseFloor) * (power > noiseFloor ? 0.2 : 0.04))
        const voiced = lag !== undefined && power >= threshold

        if (voiced) {
          if (toneLag !== undefined && Math.abs(lag - toneLag) <= 1 && power >= tonePower / 3 && power <= tonePower * 3) {
            toneFrames++
          } else {
            if (onlyLongTone()) {
              // Preserve the recent audio without letting an old machine tone count toward a new onset.
              speech = 0
              onsetLag = undefined
            }
            toneLag = lag
            tonePower = power
            toneFrames = 1
          }
          onsetLag ??= lag
          variedPitch ||= Math.abs(lag - onsetLag) > 1
          speech++
          silence = 0
          if (!started && variedPitch && speech >= onsetFrames) {
            started = true
            handlers.onSpeechStart()
          }
        } else {
          silence++
          if (speech < minimumSpeechFrames && silence >= preOnsetGapFrames) resetTurn()
        }
        if (closed || speech === 0) return
        chunks.push(Buffer.from(pcm))
        if (onlyLongTone() && chunks.length > heldToneFrames) chunks.shift()
        if (silence >= finalSilenceFrames || chunks.length >= maximumFrames) endTurn()
      }

      return {
        isSpeaking: () => !closed && (speech >= minimumSpeechFrames && !onlyLongTone() ||
          running !== undefined || queue.some(turn => turn.owner === owner)),
        push(pcm) {
          if ((!config && !recognize) || closed || !pcm.length || pcm.length > 16_000 || pcm.length % 2) return
          let offset = 0
          if (partialBytes) {
            offset = Math.min(frameBytes - partialBytes, pcm.length)
            partial.set(pcm.subarray(0, offset), partialBytes)
            partialBytes += offset
            if (partialBytes < frameBytes) return
            processFrame(partial)
            partialBytes = 0
          }
          while (!closed && offset + frameBytes <= pcm.length) {
            processFrame(pcm.subarray(offset, offset + frameBytes))
            offset += frameBytes
          }
          if (closed) return
          partialBytes = pcm.length - offset
          partial.set(pcm.subarray(offset))
        },
        endTurn() {
          if (closed) return
          if (speech >= minimumSpeechFrames && partialBytes) chunks.push(Buffer.from(partial.subarray(0, partialBytes)))
          partialBytes = 0
          endTurn(true)
        },
        close() {
          closed = true
          resetTurn()
          partialBytes = 0
          const kept = queue.filter(turn => turn.owner !== owner)
          queue.splice(0, queue.length, ...kept)
          running?.abort()
        },
      }
    },
  }
}
