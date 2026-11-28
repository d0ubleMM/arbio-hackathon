import type { PolicyVerdict, Team, VerificationPurpose } from '@core/contracts'

/** A rule that fired and the internal reason that goes with it. */
export interface Finding {
  ruleId: string
  reason: string
}

/** Verdicts carry optional keys (clippedTo, verification, approverTeam, ...) only when they apply, never as undefined. */
export function allow(reason: string): PolicyVerdict {
  return { outcome: 'allow', ruleIds: [], reasons: [reason] }
}

export function deny(ruleId: string, reason: string): PolicyVerdict {
  return { outcome: 'deny', ruleIds: [ruleId], reasons: [reason] }
}

export function denyFor(finding: Finding): PolicyVerdict {
  return deny(finding.ruleId, finding.reason)
}

/** Every needs_staff_approval verdict names the team that has to approve. */
export function needsStaffApproval(findings: readonly Finding[], approverTeam: Team): PolicyVerdict {
  return { outcome: 'needs_staff_approval', approverTeam, ruleIds: findings.map((f) => f.ruleId), reasons: findings.map((f) => f.reason) }
}

export function needsGuestVerification(finding: Finding, purpose: VerificationPurpose): PolicyVerdict {
  return { outcome: 'needs_guest_verification', verification: purpose, ruleIds: [finding.ruleId], reasons: [finding.reason] }
}
