/**
 * Voice without API keys.
 * - MockVoiceIn: energy-based voice activity detection on the 16 kHz PCM. When the guest stops talking it
 *   "recognises" the next line of a short script, so the dripping-tap demo can be driven by voice.
 *   Typed text and choice buttons work as well.
 * - MockVoiceOut: produces silent PCM paced in real time, so "speaking" lasts as long as the sentence would.
 *   The dev page can read captions aloud with the browser's speech synthesis (?speak=browser).
 */
import type { VoiceIn, VoiceInHandlers, VoiceInSession, VoiceOut, VoiceOutStream } from '../types.ts'

const SCRIPTS: Record<string, { de: string[]; en: string[] }> = {
  plumbing_leak: {
    de: ['Der Wasserhahn im Bad tropft die ganze Zeit.', 'Ja, ist ganz zu.', 'Nein, der Boden ist trocken.'],
    en: ['The tap in the bathroom keeps dripping.', 'Yes, it is fully closed.', 'No, the floor is dry.'],
  },
  heating: { de: ['Nein, heute noch nicht.'], en: ['No, not yet today.'] },
  cleaning: { de: ['Nur drei Handtücher.'], en: ['Only three towels.'] },
  mould: { de: ['Ja, es riecht muffig.'], en: ['Yes, it smells musty.'] },
  generic: { de: ['Ja.'], en: ['Yes.'] },
}

export function createMockVoiceIn(opts: { threshold?: number; minSpeechMs?: number; endSilenceMs?: number } = {}): VoiceIn {
  const threshold = opts.threshold ?? 900 // RMS on int16 scale
  const minSpeechMs = opts.minSpeechMs ?? 300
  const endSilenceMs = opts.endSilenceMs ?? 700
  return {
    name: 'mock',
    open({ language, category }, h: VoiceInHandlers): VoiceInSession {
      const script = SCRIPTS[category ?? ''] ?? SCRIPTS.generic!
      const lines = language.startsWith('en') ? script.en : script.de
      let next = 0
      let speechMs = 0
      let silenceMs = 0
      let inSpeech = false
      let closed = false
      return {
        push(pcm: Uint8Array) {
          if (closed) return
          const samples = new Int16Array(pcm.buffer, pcm.byteOffset, Math.floor(pcm.byteLength / 2))
          // 20 ms windows at 16 kHz
          for (let i = 0; i + 320 <= samples.length; i += 320) {
            let sum = 0
            for (let j = i; j < i + 320; j++) sum += samples[j]! * samples[j]!
            const rms = Math.sqrt(sum / 320)
            if (rms > threshold) {
              speechMs += 20
              silenceMs = 0
              if (!inSpeech && speechMs >= 120) {
                inSpeech = true
                h.onSpeechStart()
                h.onPartial('…')
              }
            } else if (inSpeech) {
              silenceMs += 20
              if (silenceMs >= endSilenceMs) {
                const long = speechMs >= minSpeechMs
                inSpeech = false
                speechMs = 0
                silenceMs = 0
                if (long) h.onFinal(lines[Math.min(next++, lines.length - 1)]!)
              }
            } else {
              speechMs = Math.max(0, speechMs - 20)
            }
          }
        },
        endTurn() {
          // Push-to-talk released: whatever was said counts as one turn.
          if (closed) return
          if (inSpeech || speechMs > 0) {
            inSpeech = false
            speechMs = 0
            silenceMs = 0
            h.onFinal(lines[Math.min(next++, lines.length - 1)]!)
          }
        },
        close() {
          closed = true
        },
      }
    },
  }
}

export function createMockVoiceOut(opts: { msPerChar?: number; sampleRate?: number } = {}): VoiceOut {
  const msPerChar = opts.msPerChar ?? 55
  const sampleRate = opts.sampleRate ?? 24000
  return {
    name: 'mock',
    sampleRate,
    supportedRates: [8000, 16000, 24000, 48000],
    speak(text, opts, onAudio): VoiceOutStream {
      const rate = opts.sampleRate ?? sampleRate
      const totalMs = msPerChar === 0 ? 0 : Math.min(9000, Math.max(700, text.length * msPerChar))
      let cancelled = false
      let timer: ReturnType<typeof setInterval> | null = null
      let resolveDone: () => void = () => {}
      const done = new Promise<void>((r) => (resolveDone = r))
      if (totalMs === 0) {
        resolveDone()
      } else {
        const chunkMs = 100
        const chunk = new Uint8Array(((rate * chunkMs) / 1000) * 2) // silence
        let sent = 0
        timer = setInterval(() => {
          if (cancelled || sent >= totalMs) {
            if (timer) clearInterval(timer)
            resolveDone()
            return
          }
          onAudio(chunk)
          sent += chunkMs
        }, chunkMs)
      }
      return {
        done,
        cancel() {
          cancelled = true
          if (timer) clearInterval(timer)
          resolveDone()
        },
      }
    },
  }
}
