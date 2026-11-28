import type { LanguageTag, ModelRef, SpeechToText, TextToSpeech, Transcript } from '@core/contracts'
import { analyze } from './analysis'

export const MOCK_STT_REF: ModelRef = { provider: 'mock', model: 'utf8-transcriber-1' }
export const MOCK_TTS_REF: ModelRef = { provider: 'mock', model: 'silent-wav-1' }

/** What the mock "hears" in real audio: a plausible craftsman's voice note. */
export const FIXED_TRANSCRIPT: Record<'de' | 'en', string> = {
  de: 'Ich habe mir das angesehen und melde mich gleich mit dem Ergebnis.',
  en: 'I had a look at it and will get back to you shortly with the result.',
}

const SAMPLE_RATE = 16_000
const SECONDS_PER_CHARACTER = 0.06
const MIN_SECONDS = 0.2
const MAX_SECONDS = 20
/** Spoken words per second, to give text transcripts a plausible duration. */
const WORDS_PER_SECOND = 2.5
/** Control characters other than tab, line feed and carriage return. Binary audio is full of them. */
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/

/** The bytes as text, if they are valid UTF-8 without control characters (tests pass transcripts as bytes). */
export function textOfBytes(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0) return undefined
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return undefined
  }
  if (CONTROL.test(text) || text.includes('�')) return undefined
  const trimmed = text.trim()
  return trimmed.length === 0 ? undefined : trimmed
}

function hintLanguage(hint: LanguageTag | undefined): 'de' | 'en' {
  return hint !== undefined && hint.toLowerCase().startsWith('de') ? 'de' : 'en'
}

function durationOfAudio(bytes: Uint8Array): number {
  // 16-bit mono PCM at 16 kHz after a 44-byte header is the common case; anything else is a guess anyway.
  return Math.max(1, Math.round(Math.max(0, bytes.length - 44) / (2 * SAMPLE_RATE)))
}

export function createMockSpeechToText(): SpeechToText {
  return {
    ref: MOCK_STT_REF,
    async transcribe({ audio, languageHint }): Promise<Transcript> {
      const text = textOfBytes(audio)
      if (text !== undefined) {
        const words = text.split(/\s+/).length
        return { text, language: analyze(text, languageHint).language, durationSeconds: Math.max(1, Math.round(words / WORDS_PER_SECOND)) }
      }
      const language = hintLanguage(languageHint)
      return { text: FIXED_TRANSCRIPT[language], language, durationSeconds: durationOfAudio(audio) }
    },
  }
}

function silentSamples(text: string): number {
  const seconds = Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, text.length * SECONDS_PER_CHARACTER))
  return Math.round(seconds * SAMPLE_RATE)
}

/** A RIFF/WAVE file, 16-bit mono PCM at 16 kHz, with the given number of silent samples. */
export function silentWav(samples: number): Uint8Array {
  const dataBytes = samples * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const ascii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i))
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, dataBytes, true)
  return new Uint8Array(buffer)
}

const STREAM_CHUNK_SAMPLES = 3_200

export function createMockTextToSpeech(): TextToSpeech {
  return {
    ref: MOCK_TTS_REF,
    async synthesize({ text }) {
      return { audio: silentWav(silentSamples(text)), mime: 'audio/wav' }
    },
    async stream({ text }, onChunk) {
      let remaining = silentSamples(text)
      while (remaining > 0) {
        const samples = Math.min(STREAM_CHUNK_SAMPLES, remaining)
        onChunk(new Uint8Array(samples * 2), SAMPLE_RATE)
        remaining -= samples
      }
    },
  }
}
