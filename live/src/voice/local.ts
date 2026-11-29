import { transcribeGuestLocally, speechLanguage, spokenWords, type LocalWhisperConfig, type LocalSpeechResult } from '../../../src/adapters/gradium/local-stt.ts'
import type { VoiceIn } from '../types.ts'

import type { VoiceEmotionResult } from '../../../src/core/contracts/voice-emotion-types.ts'

export type RecognizeGuestPcm = (pcm: Uint8Array, language?: string) => VoiceEmotionResult
type Transcribe = (config: LocalWhisperConfig, pcm: Buffer, language: string, options: {
  sampleRate: 16_000; signal: AbortSignal
}) => Promise<string | LocalSpeechResult>

const rate = 16_000
const bytesPerSecond = 2 * rate
const maximumTurn = bytesPerSecond * 20
const finalSilence = bytesPerSecond * 0.65
const minimumSpeech = bytesPerSecond * 0.28

function audible(pcm: Uint8Array): boolean {
  const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  let power = 0
  for (let i = 0; i < pcm.length; i += 4) power += view.getInt16(i, true) ** 2
  return power / Math.ceil(pcm.length / 4) >= 220 ** 2
}

/** Voice detection determines turn boundaries. The WAV stays on this host and enters whisper.cpp on stdin. */
export function createLocalVoiceIn(
  config?: LocalWhisperConfig,
  transcribe: Transcribe = (selected, pcm, _hint, options) => transcribeGuestLocally(selected, pcm, options),
  recognize?: RecognizeGuestPcm,
): VoiceIn {
  let workers = 0
  return {
    name: config ? 'local-whisper' : 'unavailable',
    open({ language }, handlers) {
      let bytes = 0
      let speech = 0
      let silence = 0
      let closed = false
      let chunks: Buffer[] = []
      let running: AbortController | undefined
      function endTurn() {
        const audio = chunks
        const length = bytes
        const heard = speech >= minimumSpeech
        chunks = []
        bytes = speech = silence = 0
        if ((!config && !recognize) || closed || !heard) return
        if (running || workers >= 2) {
          handlers.onError(new Error('Local speech recognition busy'))
          return
        }
        const task = new AbortController()
        running = task
        workers++
        const pcm = Buffer.concat(audio, length)
        const analyze = (hint: string | undefined) => {
          try { return recognize?.(pcm, hint) } catch { return undefined }
        }
        const unavailable = () => {
          if (closed) return
          const emotion = analyze(language)
          if (emotion && (emotion.label === 'stressed' || emotion.label === 'upset') && emotion.confidence >= 0.75)
            handlers.onFinal('', emotion)
          handlers.onError(new Error('Local speech recognition unavailable'))
        }
        void (config ? transcribe(config, pcm, language, { sampleRate: rate, signal: task.signal })
          .then(result => {
            if (closed) return
            const value = typeof result === 'string' ? { text: result } : result
            const text = spokenWords(value.text)
            if (text) handlers.onFinal(text, analyze(speechLanguage(language, value.detectedLanguage)))
          }, unavailable) : Promise.resolve().then(unavailable))
          .finally(() => {
            workers--
            running = undefined
          })
      }
      return {
        push(pcm) {
          if ((!config && !recognize) || closed || !pcm.length || pcm.length > 16_000 || pcm.length % 2) return
          const voiced = audible(pcm)
          if (!bytes && !voiced) return
          if (!bytes) handlers.onSpeechStart()
          if (voiced) { speech += pcm.length; silence = 0 }
          else silence += pcm.length
          chunks.push(Buffer.from(pcm))
          bytes += pcm.length
          if (silence >= finalSilence || bytes >= maximumTurn) endTurn()
        },
        endTurn,
        close() {
          closed = true
          chunks = []
          running?.abort()
        },
      }
    },
  }
}
