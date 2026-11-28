import type { EvalsApi } from '@core/contracts'
import { mineGaps as mine } from './mine'
import { referenceGaps as reference } from './reference'

/** Gaps visible in the event log. Pure. */
export const mineGaps: EvalsApi['mineGaps'] = (events) => mine(events)

/** Gaps visible in the reference data without any case. Pure. */
export const referenceGaps: EvalsApi['referenceGaps'] = (deps) => reference(deps)

export { answerDiffersFromProposal, sortGaps } from './mine'
export { requiredAttributeKeys, routerBrands } from './reference'
export { containsContactData, gapId, menuEntry, scrubContactData, stableId } from './util'
