import type { AdapterDeps, GeminiConfig, PerceptionModel, SpeechToText } from '@core/contracts'
import type { CrewVisitProcessing } from '../../core/contracts/crew-visit-processing'
import { createGeminiPerception } from '../../adapters/gemini'
import type { FrameScreen } from '../pilot/realtime-privacy'
import { createGeminiRepairVisualReader } from '../pilot/repair-visual'

export function createCrewVisitAnalysis(
  config: GeminiConfig | undefined, deps: AdapterDeps, screen: FrameScreen, speechToText?: SpeechToText,
): CrewVisitProcessing {
  if (!config) return {speechToText}
  function forUpload(active: () => boolean, signal: AbortSignal) {
    return createGeminiPerception(config!, {...deps,fetch:async (url,init) => {
      if (!active()) throw new Error('Crew visit ended')
      const abort = AbortSignal.any([signal,...(init?.signal ? [init.signal] : []),...(url instanceof Request ? [url.signal] : [])])
      abort.throwIfAborted()
      return (deps.fetch ?? fetch)(url,{...init,signal:abort})
    }})
  }
  return {
    speechToText,
    video:createGeminiRepairVisualReader(config,deps,screen),
    async photo({photo,phase,narration,language,signal,active}) {
      if (!active() || !await screen(photo.bytes,signal) || !active()) return
      const result = await forUpload(active,signal).analyzeMedia({purpose:'work_proof',workPhase:phase,narration,submitted:[photo],reference:[],specs:[],language})
      if (!active() || result.suspectedManipulation || result.verdict === 'suspicious') return
      return result.findings.filter(f => f.mediaId === photo.mediaId).map(f => f.label).slice(0,8).join('\n') || undefined
    },
    async compareCleaningPair(input) {
      const {reference,current,active,signal} = input
      if (!active() || !await screen(reference.bytes,signal) || !active() || !await screen(current.bytes,signal) || !active()) return
      const model: PerceptionModel & Pick<CrewVisitProcessing,'compareCleaningPair'> = forUpload(active,signal)
      return model.compareCleaningPair?.(input)
    },
  }
}
