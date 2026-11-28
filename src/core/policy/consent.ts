import { guestRequestedCompensation } from '../compensation-request'
import type { PolicyInput, PolicyVerdict } from '@core/contracts'
import { POLICY_RULE } from './rule-ids'
import { allow, deny, needsGuestVerification } from './verdict'
import { checkVerification, isRequiredPurpose } from './verification'
import { isVerificationPurpose } from './vocabulary'

/**
 * A consent step of the guest (accepting compensation, letting someone in). Where verification.requiredFor
 * makes the one-time code mandatory, the consent counts only with a valid pass for that purpose.
 */
export function evaluateGuestConsent(input: PolicyInput, purpose: unknown): PolicyVerdict {
  if (!isVerificationPurpose(purpose)) {
    return deny(POLICY_RULE.consentUnknownPurpose, 'the consent names no known verification purpose; nothing is allowed')
  }
  if (purpose === 'accept_compensation' && !guestRequestedCompensation(input.case)) return deny(POLICY_RULE.moneyGuestRequest, 'the guest has not requested compensation for this case')
  if (!isRequiredPurpose(input.rules, purpose)) return allow(`the rules require no one-time code for ${purpose}`)
  const check = checkVerification(input.case, purpose, input.rules, input.now)
  if (check.valid) return allow(check.detail)
  return needsGuestVerification({ ruleId: POLICY_RULE.consentVerification, reason: check.detail }, purpose)
}
