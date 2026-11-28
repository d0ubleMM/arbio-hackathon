import type { EvalsApi } from '@core/contracts'
import { casesFromEvents, casesFromGap } from './cases'
import { mineGaps, referenceGaps } from './gaps'
import { exportTrainingSet, report, run } from './run'

export const evalsApi: EvalsApi = {
  mineGaps,
  referenceGaps,
  casesFromGap,
  casesFromEvents,
  run,
  report,
  exportTrainingSet,
}

export { createPerturbationVariantGenerator } from './cases'
