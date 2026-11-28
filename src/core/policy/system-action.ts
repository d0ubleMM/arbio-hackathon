import type { PolicyInput, PolicyVerdict, SystemActionType, VerificationPurpose } from '@core/contracts'
import { alwaysHumanFinding, isAlwaysHuman } from './categories'
import { POLICY_RULE } from './rule-ids'
import { allow, deny, needsGuestVerification, needsStaffApproval, type Finding } from './verdict'
import { checkVerification, isRequiredPurpose } from './verification'

/**
 * What a system action does by its nature. Where verification.requiredFor makes that purpose mandatory, the
 * one-time code is required even if the action's own rule forgot to name it: a missing key must not be enough
 * to send a door code to whoever holds a forwarded guest link.
 */
const INHERENT_PURPOSE: Record<SystemActionType, VerificationPurpose | undefined> = {
  resend_access_code: 'reveal_access_secret',
  share_wifi_credentials: undefined,
  grant_late_checkout: 'change_reservation',
  grant_early_checkin: 'change_reservation',
  send_unit_info: undefined,
}
// Looked up by name, so that an action name from unvalidated rules ("toString") finds nothing inherited.
const INHERENT_BY_NAME = new Map<string, VerificationPurpose | undefined>(Object.entries(INHERENT_PURPOSE))

function purposesOf(input: PolicyInput, action: string, configured: VerificationPurpose | undefined): VerificationPurpose[] {
  const purposes: VerificationPurpose[] = configured === undefined ? [] : [configured]
  const inherent = INHERENT_BY_NAME.get(action)
  if (inherent !== undefined && inherent !== configured && isRequiredPurpose(input.rules, inherent)) purposes.push(inherent)
  return purposes
}

/** The first one-time code the action needs that the guest has not passed or that is no longer valid. */
function missingVerification(input: PolicyInput, purposes: readonly VerificationPurpose[]): { purpose: VerificationPurpose; finding: Finding } | undefined {
  for (const purpose of purposes) {
    const check = checkVerification(input.case, purpose, input.rules, input.now)
    if (!check.valid) return { purpose, finding: { ruleId: POLICY_RULE.systemVerification, reason: check.detail } }
  }
  return undefined
}

/** Why a person has to approve the action, if anyone has to. Only an explicit false waives the approval. */
function approvalFindings(input: PolicyInput, action: string, staffApproval: unknown): Finding[] {
  const findings: Finding[] = []
  if (staffApproval !== false) findings.push({ ruleId: POLICY_RULE.systemStaffApproval, reason: `${action} needs approval by the back office` })
  const category = input.case.category
  if (category !== null && isAlwaysHuman(input.rules, category)) findings.push(alwaysHumanFinding(category, `${action} is approved by a person`))
  return findings
}

/** Approvals of system actions are Guest Communication's: it stays responsible for the guest. */
export function evaluateSystemAction(input: PolicyInput, action: SystemActionType): PolicyVerdict {
  const configured = input.rules.systemActions
  if (typeof action !== 'string' || !Object.hasOwn(configured, action)) {
    return deny(POLICY_RULE.systemUnknownAction, 'the policy has no rule for this system action; nothing is allowed')
  }
  const rule = configured[action]
  const purposes = purposesOf(input, action, rule.verification)
  const missing = missingVerification(input, purposes)
  const forPerson = approvalFindings(input, action, rule.staffApproval)

  if (forPerson.length > 0) {
    // The approval does not replace the one-time code, so the verdict names both.
    const verdict = needsStaffApproval(missing === undefined ? forPerson : [...forPerson, missing.finding], 'guest_comms')
    if (missing !== undefined) verdict.verification = missing.purpose
    return verdict
  }
  if (missing !== undefined) return needsGuestVerification(missing.finding, missing.purpose)
  return allow(
    purposes.length === 0
      ? `${action} needs neither approval nor a one-time code`
      : `${action} needs no approval and the guest passed the one-time code for ${purposes.join(' and ')}`,
  )
}
