import type { EvalCase } from '@core/contracts'
import { applianceFactCases } from './appliance'
import { arrivalFactCases } from './arrival'
import { conversationClassificationCases, conversationFactCases } from './conversations'
import { craftsmanCases } from './craftsmen'
import { injectionCases } from './injection'
import { knowledgeCases } from './knowledge'
import { processCases } from './process'
import { situationClassificationCases, situationFactCases } from './situations'

/**
 * The labelled seed set of eval cases, written out as data from Arbio's pack (data/arbio-pack). Nothing
 * here reads the pack at run time.
 */

/** Cases from Arbio's own material: guest messages, job notes, partner updates, knowledge and rules. */
export const packEvalCases: EvalCase[] = [
  ...situationClassificationCases,
  ...conversationClassificationCases,
  ...situationFactCases,
  ...conversationFactCases,
  ...craftsmanCases,
  ...knowledgeCases,
  ...processCases,
]

/** Synthetic cases for guest language and injection detection. */
export const handwrittenEvalCases: EvalCase[] = [...applianceFactCases, ...arrivalFactCases, ...injectionCases]

/** Everything, for runners that look for one list (scripts/evals/run.ts reads `evalCases`). */
export const evalCases: EvalCase[] = [...packEvalCases, ...handwrittenEvalCases]
