import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { encodeWav, LinearResampler, parseWav } from '../gradium/audio'

export const publicEvaluationAudio = process.env.ARBIO_VOICE_EVAL_DIR
export const publicGermanEvaluationAudio = process.env.ARBIO_VOICE_EVAL_DE_DIR

/** Test-only public CREMA-D held-out speaker, same words and actor across emotions. */
export function heldOutDfa(emotion: 'ANG' | 'NEU', sampleRate = 16_000): Uint8Array {
  if (!publicEvaluationAudio) throw new Error('Set ARBIO_VOICE_EVAL_DIR to the downloaded CREMA-D directory')
  return readSpeech(join(publicEvaluationAudio, `1004_DFA_${emotion}_XX.wav`), sampleRate)
}

/** Test-only public Berlin EmoDB held-out speaker, same actor and phrase across emotions. */
export function heldOutGerman(emotion: 'anger' | 'neutral', sampleRate = 16_000): Uint8Array {
  if (!publicGermanEvaluationAudio) throw new Error('Set ARBIO_VOICE_EVAL_DE_DIR to the extracted Berlin EmoDB WAV folder')
  return readSpeech(join(publicGermanEvaluationAudio, emotion === 'anger' ? '15b03Wa.wav' : '15b03Nb.wav'), sampleRate)
}

function readSpeech(file: string, sampleRate: number): Uint8Array {
  const wave = readFileSync(file)
  const format = parseWav(wave)
  if (!format || format.sampleRate !== 16_000 || format.channels !== 1 || format.bitsPerSample !== 16)
    throw new Error('Unexpected sample format')
  if (sampleRate === 16_000) return wave
  const mono = Int16Array.from({ length: format.dataLength / 2 }, (_, i) => wave.readInt16LE(format.dataOffset + i * 2))
  const samples = new LinearResampler(format.sampleRate, sampleRate).process(mono)
  const pcm = Buffer.alloc(samples.length * 2)
  for (let i = 0; i < samples.length; i++) pcm.writeInt16LE(samples[i], i * 2)
  return encodeWav(pcm, sampleRate)
}
