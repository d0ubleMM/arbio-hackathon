import type { PolicyRules, PolicySubject, PolicyVerdict } from '@core/contracts'
import { exceeds, formatLevel, formatMinor, isMoney } from './minor'
import { POLICY_RULE } from './rule-ids'
import { allow, needsStaffApproval, type Finding } from './verdict'
import { teamFromRules } from './vocabulary'

type DispatchSubject = Extract<PolicySubject, { kind: 'dispatch' }>
type ContractorCostSubject = Extract<PolicySubject, { kind: 'contractor_cost' }>

/** Engaging an external firm goes to the contractor approval team (Arbio: Property Management). */
export function evaluateDispatch(rules: PolicyRules, subject: DispatchSubject): PolicyVerdict {
  // Fail closed: only an explicit false counts as "not external" or as "no approval needed".
  if (subject.external !== false && rules.contractor.externalNeedsApproval !== false) {
    const urgency = subject.actFirst === true ? ', also when the work is urgent' : ''
    const finding = { ruleId: POLICY_RULE.dispatchExternalApproval, reason: `engaging an external firm needs approval by the back office${urgency}` }
    return needsStaffApproval([finding], teamFromRules(rules.contractor.approvalTeam))
  }
  return allow(subject.external === false ? 'the work goes to a contractor of the company' : 'external firms may be engaged without approval')
}

/**
 * A cost estimate above costApprovalAbove needs approval; above ownerConsentAbove the owner's written consent
 * comes first, and since owners talk only to Property Management that also goes through the approval team,
 * even where the owner's level lies below the approval limit. The estimate was read from a craftsman's message
 * by a model: anything that is not an amount counts as above both.
 */
export function evaluateContractorCost(rules: PolicyRules, subject: ContractorCostSubject): PolicyVerdict {
  const readable = isMoney(subject.amount)
  const amount = readable ? subject.amount.amountMinor : Number.NaN
  const cost = readable ? `the cost estimate of ${formatMinor(amount)}` : 'the cost estimate, which is not a readable amount,'
  const findings: Finding[] = []
  if (exceeds(amount, rules.contractor.costApprovalAbove)) {
    findings.push({ ruleId: POLICY_RULE.contractorCostLimit, reason: `${cost} is above the approval limit of ${formatLevel(rules.contractor.costApprovalAbove)}` })
  }
  const ownerConsent = exceeds(amount, rules.contractor.ownerConsentAbove)
  if (ownerConsent) {
    findings.push({
      ruleId: POLICY_RULE.contractorOwnerConsent,
      reason: `${cost} is above ${formatLevel(rules.contractor.ownerConsentAbove)}, beyond which the owner has to agree in writing`,
    })
  }
  if (findings.length === 0) return allow(`${cost} is within the approval limit and the owner's budget`)
  const verdict = needsStaffApproval(findings, teamFromRules(rules.contractor.approvalTeam))
  if (ownerConsent) verdict.ownerConsent = true
  return verdict
}
