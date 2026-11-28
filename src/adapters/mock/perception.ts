import type { ModelRef, PerceptionModel } from '@core/contracts'
import { classifyByKeywords } from './classify'
import { interpretContractorText } from './contractor'
import { interpretExternalText } from './external'
import { extractFactsFromText } from './extract'
import { analyzeMockMedia } from './media'
import { asksForHuman, looksLikeInjection, summaryLines, toneOf } from './signals'
import { restateAnswer } from './staff-answer'

export const MOCK_PERCEPTION_REF: ModelRef = { provider: 'mock', model: 'keyword-perception-1' }

/**
 * The deterministic perception model: keyword overlap instead of a language model. It never returns a fact
 * key outside the given specs, an enum value outside their options or a playbook id outside the candidates.
 */
export function createMockPerception(): PerceptionModel {
  return {
    ref: MOCK_PERCEPTION_REF,

    async classify({ text, language, candidates }) {
      const suspectedInjection = looksLikeInjection(text)
      const result = classifyByKeywords(text, language, candidates)
      const known = result.playbookId !== null && candidates.some(candidate => candidate.id === result.playbookId)
      return { playbookId: known ? result.playbookId : null, confidence: known ? result.confidence : 0, suspectedInjection }
    },

    async extractFacts({ text, language, specs, known }) {
      const suspectedInjection = looksLikeInjection(text)
      return {
        facts: extractFactsFromText({ text, language, specs, known }),
        guestSummary: summaryLines(text),
        wantsHuman: asksForHuman(text),
        tone: toneOf(text),
        suspectedInjection,
      }
    },

    async analyzeMedia(input) {
      return analyzeMockMedia(input)
    },

    async interpretContractorMessage(input) {
      return interpretContractorText(input)
    },

    async restateStaffAnswer(input) {
      return restateAnswer(input)
    },

    async interpretExternalMessage(input) {
      return interpretExternalText(input)
    },
  }
}
