import type { VoiceEmotionLabel, VoiceEmotionRecognizer, VoiceEmotionResult } from '@core/contracts'
import english from './crema-d-acoustic-v1.json'
import german from './emodb-acoustic-v1.json'
import { voiceFeatures } from './features'

const labels: Readonly<Record<string, VoiceEmotionLabel>> = {
  ANG: 'upset', DIS: 'unknown', FEA: 'stressed', HAP: 'positive', NEU: 'calm', SAD: 'unknown', BOR: 'unknown',
}

function layer(input: number[], weights: readonly (readonly number[])[], bias: readonly number[]) {
  return weights.map((row, i) => row.reduce((sum, weight, j) => sum + weight * input[j], bias[i]))
}

function unknown(model: string): VoiceEmotionResult {
  return { label: 'unknown', confidence: 0, model }
}

/** Acted-speech models calibrated on speakers excluded from each training split. */
export const localVoiceEmotion: VoiceEmotionRecognizer = {
  recognize(wave, languageHint) {
    const language = languageHint?.toLowerCase().split('-')[0]
    if (language !== 'en' && language !== 'de') return unknown('unsupported-language')
    const artifact = language === 'de' ? german : english
    const model = language === 'de' ? 'emodb-acoustic-v1' : 'crema-d-acoustic-v1'
    const features = voiceFeatures(wave)
    if (!features) return unknown(model)
    const normalized = features.map((x, i) => Math.max(-7, Math.min(7, (x - artifact.mean[i]) / artifact.scale[i])))
    const hidden = layer(normalized, artifact.inputWeights, artifact.hiddenBias).map(Math.tanh)
    const logits = layer(hidden, artifact.outputWeights, artifact.outputBias).map(x => x / artifact.temperature)
    const highest = Math.max(...logits)
    const winner = logits.indexOf(highest)
    const confidence = 1 / logits.reduce((sum, value) => sum + Math.exp(value - highest), 0)
    const label = labels[artifact.classes[winner]]
    if (label === 'unknown' || confidence < artifact.thresholds[winner]) return unknown(model)
    return { label, confidence, model }
  },
}

export function recognizeVoiceEmotion(wave: Uint8Array, recognizer: VoiceEmotionRecognizer, language?: string): VoiceEmotionResult {
  try { return recognizer.recognize(wave, language) }
  catch { return unknown('unavailable') }
}
