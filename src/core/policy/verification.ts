import type { CaseState, IsoTime, PolicyRules, VerificationPurpose, VerificationState } from '@core/contracts'

const MS_PER_MINUTE = 60_000
/**
 * How far a pass may be stamped after `now` and still count: a caller may hold a clock reading taken just
 * before the pass was stored. Event times come from the engine's own clock, so a pass dated further ahead
 * means the clocks disagree, and an unbounded allowance would stretch the validity by the whole gap.
 */
const CLOCK_SKEW_MS = 60_000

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
  const ageMs = Date.parse(now) - Date.parse(latest.at)
  // Written so that NaN (an unreadable time or limit) is never valid.
  if (!(ageMs <= validForMinutes * MS_PER_MINUTE)) {
    const why = Number.isNaN(ageMs) || Number.isNaN(validForMinutes) ? 'cannot be dated' : `is older than ${validForMinutes} minutes`
    return { valid: false, detail: `the verification for ${purpose} ${why}` }
  }
  if (ageMs < -CLOCK_SKEW_MS) {
    return { valid: false, detail: `the verification for ${purpose} is dated after the current time; the clocks disagree` }
  }
  return { valid: true, detail: `the verification for ${purpose} passed within the last ${validForMinutes} minutes` }
}

/** Whether the rules make a one-time code mandatory for the purpose. A list that cannot be read requires it. */
export function isRequiredPurpose(rules: PolicyRules, purpose: VerificationPurpose): boolean {
  const required: unknown = rules.verification.requiredFor
  return !Array.isArray(required) || required.includes(purpose)
}

/** Whether the latest verification for the purpose passed and is not older than validForMinutes. */
export function verificationValid(caseState: CaseState, purpose: VerificationPurpose, rules: PolicyRules, now: IsoTime): boolean {
  return checkVerification(caseState, purpose, rules, now).valid
}
