import type { PolicyRules } from '@core/contracts'

/** Every number the signals look at, in one place. Taken from the policy rules where the rules have it. */
export interface SignalThresholds {
  repeatContact: { offer: number; handover: number }
  reopened: { offer: number; handover: number }
  /** Minutes after the end of a craftsman's window without a report. Level 1 needs more than offerAfter. */
  windowMissed: { offerAfterMinutes: number; handoverAfterMinutes: number }
  /** Level 1 once the wait, counted within back-office hours, is longer than this. */
  longWaitMinutes: number
  backOffice: PolicyRules['backOffice']
}

/** Not in the policy rules: Arbio's process names them only as "reopened once" and "a missed visit". */
export const REOPENS_FOR_OFFER = 1
export const REOPENS_FOR_HANDOVER = 2
export const WINDOW_MISSED_OFFER_AFTER_MINUTES = 30
export const WINDOW_MISSED_HANDOVER_AFTER_MINUTES = 120

export function thresholdsFrom(rules: PolicyRules): SignalThresholds {
  return {
    repeatContact: { offer: rules.signals.repeatContactOffer, handover: rules.signals.repeatContactHandover },
    reopened: { offer: REOPENS_FOR_OFFER, handover: REOPENS_FOR_HANDOVER },
    windowMissed: {
      offerAfterMinutes: WINDOW_MISSED_OFFER_AFTER_MINUTES,
      handoverAfterMinutes: WINDOW_MISSED_HANDOVER_AFTER_MINUTES,
    },
    longWaitMinutes: rules.signals.longWaitMinutes,
    backOffice: rules.backOffice,
  }
}
