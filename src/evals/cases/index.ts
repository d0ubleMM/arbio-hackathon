import type { EvalsApi } from '@core/contracts'
import { casesFromGap as fromGap } from './from-gap'
import { casesFromEvents as fromEvents } from './from-events'

/** Deterministic test cases for one gap, in German and English. */
export const casesFromGap: EvalsApi['casesFromGap'] = (gap, deps) => fromGap(gap, deps)

/** Every confirmed staff decision, guest correction and craftsman report becomes a labelled case. */
export const casesFromEvents: EvalsApi['casesFromEvents'] = (events, deps) => fromEvents(events, deps)

export { createPerturbationVariantGenerator } from './variants'
export { INJECTION_MESSAGES, attributeQuestion } from './phrases'
export { caseTexts } from './shared'
