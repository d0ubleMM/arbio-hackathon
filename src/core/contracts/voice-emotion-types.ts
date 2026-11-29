export type VoiceEmotionLabel = 'positive' | 'calm' | 'stressed' | 'upset' | 'unknown'

/** A probabilistic acoustic indication from one attributed guest turn. */
export interface VoiceEmotionResult {
  label: VoiceEmotionLabel
  confidence: number
  model: string
}

/** Runs on the host on bounded mono PCM16 WAV, without a remote dependency. */
export interface VoiceEmotionRecognizer {
  recognize(wave: Uint8Array, languageHint?: string): VoiceEmotionResult
}
