import type { SignalsApi } from '@core/contracts'
import { evaluate } from './evaluate'

/**
 * Signals: noticing when a guest needs a person. evaluate is state-based and idempotent; it raises each kind
 * at most once per level per case and stays silent for resolved and handed-over cases. Level 1 means
 * "offer a person", level 2 "a person takes over without asking" (SignalRaised).
 */
export const signalsApi: SignalsApi = { evaluate }

export { countNewContacts } from './detectors'
export type { Detection } from './detectors'
export { minutesWithinHours } from './office-hours'
export type { OfficeHours } from './office-hours'
export { thresholdsFrom } from './thresholds'
export type { SignalThresholds } from './thresholds'
