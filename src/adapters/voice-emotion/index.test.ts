import { expect, test } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { encodeWav, parseWav } from '../gradium/audio'
import { localVoiceEmotion } from './index'
import { voiceFeatures } from './features'
import { heldOutDfa, heldOutGerman, publicEvaluationAudio, publicGermanEvaluationAudio } from './test-support'

test('abstains on invalid audio, silence, an unmodulated tone, and audio too short for speech', () => {
  const tone = Buffer.alloc(32000)
  for (let i = 0; i < tone.length / 2; i++) tone.writeInt16LE(Math.round(10_000 * Math.sin(i * 2 * Math.PI / 80)), i * 2)
  for (const wave of [new Uint8Array(5), encodeWav(new Uint8Array(32000), 16_000), encodeWav(tone, 16_000),
    encodeWav(tone.subarray(0, 3200), 16_000)]) {
    expect(localVoiceEmotion.recognize(wave, 'en')).toEqual({ label: 'unknown', confidence: 0, model: 'crema-d-acoustic-v1' })
  }
  for (const language of ['fr', undefined])
    expect(localVoiceEmotion.recognize(encodeWav(tone, 16_000), language)).toMatchObject({ label: 'unknown', model: 'unsupported-language' })
})

test('runs the trained classifier on an expressive, non-silent synthetic vowel sequence in CI', () => {
  const rate = 16000
  const pcm = Buffer.alloc(2 * rate * 2)
  let phase = 0
  for (let i = 0; i < pcm.length / 2; i++) {
    const time = i / rate
    const pitch = 150 + 30 * Math.sin(2 * Math.PI * time * 1.25)
    phase += 2 * Math.PI * pitch / rate
    const vowel = Math.floor(time * 4) % 4
    const formant = [350, 640, 565, 420][vowel]
    let wave = 0
    for (let harmonic = 1; harmonic <= 12; harmonic++) {
      const weight = Math.exp(-0.5 * (((harmonic * pitch - formant) / 240) ** 2)) / harmonic
      wave += weight * Math.sin(phase * harmonic)
    }
    const envelope = Math.sin(Math.PI * (time * 4 % 1)) ** 2
    pcm.writeInt16LE(Math.round(wave * envelope * 12_000), i * 2)
  }
  const wave = encodeWav(pcm, rate)
  expect(voiceFeatures(wave)).toHaveLength(70)
  for (const [language, model] of [['en', 'crema-d-acoustic-v1'], ['de', 'emodb-acoustic-v1']]) {
    const result = localVoiceEmotion.recognize(wave, language)
    expect(result).toMatchObject({ model, label: expect.stringMatching(/^(positive|calm|stressed|upset|unknown)$/) })
    expect(result.confidence).toBeGreaterThanOrEqual(0)
    expect(result.confidence).toBeLessThanOrEqual(1)
  }
})

test.skipIf(!publicGermanEvaluationAudio)('uses the German classifier for same-phrase German anger and calm controls', () => {
  for (const rate of [16_000, 24_000]) {
    const upset = localVoiceEmotion.recognize(heldOutGerman('anger', rate), 'de-DE')
    expect(upset).toMatchObject({ model: 'emodb-acoustic-v1', label: 'upset' })
    expect(upset.confidence).toBeGreaterThan(0.75)
    expect(localVoiceEmotion.recognize(heldOutGerman('neutral', rate), 'de-DE').label).not.toMatch(/upset|stressed/)
  }
})

test.skipIf(!publicEvaluationAudio)('distinguishes same-speaker, same-phrase held-out clips and keeps the result after lowering gain', () => {
  for (const sampleRate of [16_000, 24_000]) {
    const angry = heldOutDfa('ANG', sampleRate)
    const neutral = heldOutDfa('NEU', sampleRate)
    const sameAngryAtLowerGain = Buffer.from(angry)
    const offset = parseWav(sameAngryAtLowerGain)!.dataOffset
    for (let i = offset; i + 1 < sameAngryAtLowerGain.length; i += 2)
      sameAngryAtLowerGain.writeInt16LE(Math.round(sameAngryAtLowerGain.readInt16LE(i) * 0.32), i)
    for (const wave of [angry, sameAngryAtLowerGain]) {
      expect(localVoiceEmotion.recognize(wave, 'en')).toMatchObject({ label: 'upset', confidence: expect.any(Number) })
      expect(localVoiceEmotion.recognize(wave, 'en').confidence).toBeGreaterThan(0.75)
    }
    expect(localVoiceEmotion.recognize(neutral, 'en').label).not.toMatch(/upset|stressed/)
  }
})

test.skipIf(!publicEvaluationAudio)('classifies calm, positive, and stressed speech from a held-out actor', () => {
  const examples = [
    ['1069_TAI_NEU_XX.wav', 'calm'], ['1069_DFA_HAP_XX.wav', 'positive'], ['1069_DFA_FEA_XX.wav', 'stressed'],
  ] as const
  for (const [file, label] of examples)
    expect(localVoiceEmotion.recognize(readFileSync(join(publicEvaluationAudio!, file)), 'en')).toMatchObject({ label })
})
