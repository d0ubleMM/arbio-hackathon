import { transcribeLocally } from '../../adapters/gradium/local-stt'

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

export function createRealtimeTranscriber(modelPath: string) {
  let running = 0
  return async (wave: Uint8Array, language: 'de' | 'en'): Promise<string> => {
    if (running >= 2) throw new Error('Local speech processing busy')
    const pcm = realtimePcm(wave)
    running++
    try { return await transcribeLocally({modelPath}, pcm, language) }
    finally { running-- }
  }
}
