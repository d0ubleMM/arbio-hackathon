import type { PolicyVerdict } from '@core/contracts'

/** Verdicts carry clippedTo and verification only when they apply, never as undefined keys. */
export function allow(reason: string): PolicyVerdict {
  return { outcome: 'allow', ruleIds: [], reasons: [reason] }
}

export function deny(ruleId: string, reason: string): PolicyVerdict {
  return { outcome: 'deny', ruleIds: [ruleId], reasons: [reason] }
}

export function needsStaffApproval(ruleId: string, reason: string): PolicyVerdict {
  return { outcome: 'needs_staff_approval', ruleIds: [ruleId], reasons: [reason] }
}
