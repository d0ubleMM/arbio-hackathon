import type { CaseState, IsoTime, PolicyRules, VerificationPurpose, VerificationState } from '@core/contracts'

const MS_PER_MINUTE = 60_000

export interface VerificationCheck {
  valid: boolean
  /** Internal reason for the audit trail. */
  detail: string
}

/** An unreadable timestamp counts as the newest entry: it can block a verification but never validate one. */
function timeOrNewest(at: string): number {
  const ms = Date.parse(at)
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms
}

/** The entry with the latest time; among entries of the same instant the one stored last. */
function latestVerification(verifications: readonly VerificationState[], purpose: VerificationPurpose): VerificationState | undefined {
  let latest: VerificationState | undefined
  let latestAt = Number.NEGATIVE_INFINITY
  for (const entry of verifications) {
    if (entry.purpose !== purpose) continue
    const at = timeOrNewest(entry.at)
    if (at >= latestAt) {
      latest = entry
      latestAt = at
    }
  }
  return latest
}

export function checkVerification(caseState: CaseState, purpose: VerificationPurpose, rules: PolicyRules, now: IsoTime): VerificationCheck {
  const latest = latestVerification(caseState.verifications, purpose)
  if (latest === undefined) return { valid: false, detail: `no one-time code was passed for ${purpose} in this case` }
  if (latest.status !== 'passed') {
    const state = latest.status === 'failed' ? 'failed' : 'was requested but has not been confirmed'
    return { valid: false, detail: `the latest one-time code for ${purpose} ${state}` }
  }
  const validForMinutes = rules.verification.validForMinutes
  // A pass stamped slightly after `now` is valid: a caller may hold a clock reading taken just before the
  // pass was stored. Event times come from the store's own clock, so nobody can post-date a pass.
  const ageMs = Date.parse(now) - Date.parse(latest.at)
  // Written so that NaN (an unreadable time or limit) is never valid.
  if (!(ageMs <= validForMinutes * MS_PER_MINUTE)) {
    const why = Number.isNaN(ageMs) || Number.isNaN(validForMinutes) ? 'cannot be dated' : `is older than ${validForMinutes} minutes`
    return { valid: false, detail: `the verification for ${purpose} ${why}` }
  }
  return { valid: true, detail: `the verification for ${purpose} passed within the last ${validForMinutes} minutes` }
}

/** Whether the latest verification for the purpose passed and is not older than validForMinutes. */
export function verificationValid(caseState: CaseState, purpose: VerificationPurpose, rules: PolicyRules, now: IsoTime): boolean {
  return checkVerification(caseState, purpose, rules, now).valid
}
