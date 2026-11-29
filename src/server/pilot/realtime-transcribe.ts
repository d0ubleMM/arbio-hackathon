import { transcribeGuestLocally, transcribeLocally, type LocalSpeechResult } from '../../adapters/gradium/local-stt'

// The browser's VoiceSegments emits canonical mono, 24 kHz signed PCM WAV.
// Keep the original voice on this host and bypass a decoder subprocess for each turn.
export function realtimePcm(wave: Uint8Array): Buffer {
  const w = Buffer.from(wave.buffer, wave.byteOffset, wave.byteLength)
  if (w.length < 46 || w.length > 44 + 24_000 * 2 * 21 || (w.length - 44) % 2 ||
    w.toString('ascii', 0, 4) !== 'RIFF' || w.readUInt32LE(4) !== w.length - 8 ||
    w.toString('ascii', 8, 16) !== 'WAVEfmt ' || w.readUInt32LE(16) !== 16 ||
    w.readUInt16LE(20) !== 1 || w.readUInt16LE(22) !== 1 || w.readUInt32LE(24) !== 24_000 ||
    w.readUInt32LE(28) !== 48_000 || w.readUInt16LE(32) !== 2 || w.readUInt16LE(34) !== 16 ||
    w.toString('ascii', 36, 40) !== 'data' || w.readUInt32LE(40) !== w.length - 44)
    throw new Error('Invalid live speech turn')
  return w.subarray(44)
}

export class RealtimeTranscriptionBusy extends Error {}

export function createRealtimeTranscriber(modelPath: string, executable?: string) {
  let running = 0
  let checkingOutput = false
  return async (wave: Uint8Array, language: 'de' | 'en', detectLanguage?: boolean, signal?: AbortSignal): Promise<string | LocalSpeechResult> => {
    signal?.throwIfAborted()
    if (running >= 2 || (!detectLanguage && checkingOutput)) throw new RealtimeTranscriptionBusy()
    const pcm = realtimePcm(wave)
    running++
    if (!detectLanguage) checkingOutput = true
    try {
      const config = { modelPath, executable }
      return detectLanguage ? await transcribeGuestLocally(config, pcm, { signal, languageHint: language })
        : await transcribeLocally(config, pcm, language, { signal })
    }
    finally {
      running--
      if (!detectLanguage) checkingOutput = false
    }
  }
}
