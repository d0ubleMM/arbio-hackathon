import type { MediaInput, SpeechToText } from './ports'
import type { RedactedText } from './security'
import type { CrewEvidencePhase, CrewVisitComparison } from './crew-evidence'

export interface CrewVisitProcessing {
  speechToText?: Pick<SpeechToText, 'transcribe'>
  photo?(input: { photo: MediaInput; phase: CrewEvidencePhase; narration?: RedactedText; language: string; signal: AbortSignal; active(): boolean }): Promise<string | undefined>
  video?(input: {
    bytes: Uint8Array; mime: string; durationSeconds: number; language?: string; workPhase?: CrewEvidencePhase; signal: AbortSignal
    mayAnalyzeFrame?(): boolean | Promise<boolean>
  }): Promise<{ status: 'observed' | 'unclear' | 'unavailable'; observations: { atSeconds: number; label: string }[] }>
  compareCleaningPair?(input: {
    reference: MediaInput; current: MediaInput; referencePurpose: 'before_work'; language: string
    signal: AbortSignal; active(): boolean
  }): Promise<Omit<CrewVisitComparison, 'referenceMediaId' | 'referencePurpose'> | undefined>
}
