import type { AdapterDeps, DecisionModel, GeminiConfig, ModelRef, PerceptionModel } from '@core/contracts'
import { analyzeMedia } from './analyze-media'
import { compareCleaningPair } from './cleaning-pair'
import { classify } from './classify'
import { interpretContractorMessage } from './contractor'
import { decide } from './decision'
import { extractFacts } from './extract-facts'
import { interpretExternalMessage } from './external'
import { createRuntime } from './runtime'
import type { GeminiOverrides } from './runtime'
import { restateStaffAnswer } from './staff-answer'

/**
 * Gemini adapter: seeing, understanding and closed-choice decisions.
 *
 * What the two models built here guarantee to the rest of the system:
 * - A model only ever fills a closed form. Every call uses structured output whose enums are the closed
 *   sets of that call, and the answer is validated again in code; whatever lies outside is dropped.
 * - Untrusted text reaches the model inside named data sections, after a fixed instruction block. Free
 *   text coming back is reduced to inert single lines.
 * - Perception answers with a safe result when the content of an answer cannot be used, and rejects with
 *   a GeminiError when the provider could not be reached in time (an outage is not a judgement).
 *   The decision model rejects with a GeminiError on every failure, so the caller's fallback applies.
 * - Time limits: 10 s for text and decisions, 45 s for media, one retry after a network error or a 5xx.
 * - Every interaction is sent with store false, so the provider keeps neither request nor answer. Videos go
 *   through the Files API and are deleted after use; a video the API rejects is re-encoded with ffmpeg
 *   (H.264/AAC in MP4) and sent once more.
 * - The API key lives in one closure (client.ts). It is on no returned object and in no log line or error.
 */

const PROVIDER = 'gemini'

/** One ref for two models: text goes to the fast model, media to the strong one. */
function perceptionRef(config: GeminiConfig): ModelRef {
  const model = config.modelFast === config.modelStrong ? config.modelFast : `${config.modelFast}+${config.modelStrong}`
  return { provider: PROVIDER, model }
}

export function createGeminiPerception(config: GeminiConfig, deps: AdapterDeps, overrides: GeminiOverrides = {}): PerceptionModel {
  const runtime = createRuntime(config, deps, overrides)
  return {
    ref: perceptionRef(config),
    classify: (input) => classify(runtime, input),
    extractFacts: (input) => extractFacts(runtime, input),
    analyzeMedia: (input) => analyzeMedia(runtime, input),
    compareCleaningPair: input => compareCleaningPair(runtime, input),
    interpretContractorMessage: (input) => interpretContractorMessage(runtime, input),
    restateStaffAnswer: (input) => restateStaffAnswer(runtime, input),
    interpretExternalMessage: (input) => interpretExternalMessage(runtime, input),
  }
}

export function createGeminiDecisionModel(config: GeminiConfig, deps: AdapterDeps, overrides: GeminiOverrides = {}): DecisionModel {
  const runtime = createRuntime(config, deps, overrides)
  return {
    ref: { provider: PROVIDER, model: runtime.models.decision ?? runtime.models.fast },
    decide: (context) => decide(runtime, context),
  }
}

export { GeminiError, isGeminiError } from './errors'
export type { GeminiErrorKind } from './errors'
export type { GeminiApi } from './client'
export type { GeminiOverrides, GeminiTimeouts } from './runtime'
export { createFfmpegTranscoder } from './transcode'
export type { Transcoder } from './transcode'
